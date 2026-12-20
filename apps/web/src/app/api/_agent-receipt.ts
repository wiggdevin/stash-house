import { holdChangeMedia, isAgentChangeTooLargeError, type Store } from "@stash/data";
import type { StoreAgentChange } from "@stash/schema";
import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { liveRun, MAX_RUN_CHANGES, recordRunChange, retractRunChange, runChangeRefusal } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/api-kit";

/**
 * A typed store change, or null when the write changed no row. @stash/data's wrappers return a change for every
 * write, so a write that changed nothing (a rename to the same title, a pick that was there already) records nothing
 * instead of an empty change on the run's receipt.
 */
export const changedRows = <C extends StoreAgentChange>(change: C | null | undefined): C | null =>
  change && (Object.values(change.rows).some((d) => d.length > 0) || change.merge !== undefined) ? change : null;

export function agentRunIdOf(req: Request): string | null {
  const raw = req.headers.get(AGENT_RUN_HEADER)?.trim();
  return raw && raw.length <= 120 ? raw : null;
}

/** An agent run's write refused before anything committed, with the status and reason the caller answers. */
export class AgentChangeRefusedError extends Error {
  constructor(readonly status: number, message: string, readonly reason: string) { super(message); this.name = "AgentChangeRefusedError"; }
  response(): Response {
    return Response.json({ error: this.message, reason: this.reason, changed: false }, { status: this.status, headers: { "cache-control": "no-store" } });
  }
}
export const isAgentChangeRefused = (e: unknown): e is AgentChangeRefusedError => e instanceof AgentChangeRefusedError;

/**
 * Why the run named by the request's run header cannot take a change now, or null when it can. A request can only
 * add to a run of its own workspace and user, so one actor's run header never puts changes into another actor's
 * receipt. Writes nothing.
 */
export function agentChangeRefusal(req: Request): AgentChangeRefusedError | null {
  const runId = agentRunIdOf(req), run = runId ? liveRun(runId) : undefined;
  if (run) {
    let scope: { workspaceId: string; userId: string } | null = null;
    try { scope = requestStoreScope(req); } catch { scope = null; }
    if (!scope || run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) {
      return new AgentChangeRefusedError(403, "this agent run belongs to another workspace or person; nothing was changed", "foreign-run");
    }
  }
  switch (runId ? runChangeRefusal(runId) : "no-run") {
    case null: return null;
    case "full": return new AgentChangeRefusedError(409, `the agent run already holds ${MAX_RUN_CHANGES} changes, so this one could not be recorded for undo; nothing was changed`, "full");
    case "journal-unavailable": return new AgentChangeRefusedError(503, "the agent run cannot record changes for undo right now; nothing was changed", "journal-unavailable");
    default: return new AgentChangeRefusedError(403, "the agent run is not live, so this change could not be recorded for undo; nothing was changed", "no-run");
  }
}

/**
 * Runs an agent run's write and records its change in one store transaction, so the write commits only once its
 * change is on the run's receipt and journal. `describe` names the change of the write's result (null: the write
 * changed nothing and records nothing). Throws AgentChangeRefusedError with nothing written when the run cannot take
 * the change (checked before the write, and again by the record itself), or when the change is too large to record.
 * A change recorded before a commit that then fails is taken back.
 */
export function commitAgentChange<T>(
  req: Request, store: Store, write: () => T, describe: (result: T) => { change: Record<string, unknown>; label: string } | null,
): T {
  const refused = agentChangeRefusal(req);
  if (refused) throw refused;
  const runId = agentRunIdOf(req)!;
  const held: { change: Record<string, unknown> | null } = { change: null };
  try {
    return store.transaction(() => {
      const result = write(), d = describe(result);
      if (d) {
        // Uploads the change references are held in this transaction (typed changes carry their hold already), and the
        // run's journal marks the change in it too, so the hold, the mark and the write commit or roll back together.
        const change = holdChangeMedia(store, d.change);
        if (!recordRunChange(runId, change, d.label)) {
          throw agentChangeRefusal(req) ?? new AgentChangeRefusedError(503, "the change could not be recorded for undo; nothing was changed", "journal-unavailable");
        }
        held.change = change;
      }
      return result;
    });
  } catch (e) {
    if (held.change) retractRunChange(runId, held.change);
    if (isAgentChangeTooLargeError(e)) throw new AgentChangeRefusedError(413, `${e.message}; nothing was changed`, "too-large");
    throw e;
  }
}

/**
 * A write that people and agent runs both make: without a run header it runs as it always has and keeps nothing;
 * with one it goes through commitAgentChange, so it commits only together with its recorded change.
 */
export function agentWrite<T>(
  req: Request, store: Store, write: () => T, describe: (result: T) => { change: Record<string, unknown>; label: string } | null,
): T {
  return agentRunIdOf(req) === null ? write() : commitAgentChange(req, store, write, describe);
}

/**
 * @deprecated Records after the write has committed, so a run that cannot take the change still gets the write.
 * Kept only for agent/research/route.ts until its owner moves it to commitAgentChange; do not add callers.
 *
 * Record-after-commit, for routes outside this lane that still record their legacy change after the write: adds
 * the change to the request's live run of the same workspace and user. Returns whether it was kept. Prefer
 * commitAgentChange, which refuses the write instead of committing it without its change.
 */
export function recordAgentChange(req: Request, change: Record<string, unknown>, label?: string): boolean {
  const runId = agentRunIdOf(req);
  if (!runId || agentChangeRefusal(req)) return false;
  return recordRunChange(runId, change, label);
}
