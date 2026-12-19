import type { Store } from "./store";
import { nowIso } from "./util";

/**
 * Commit evidence for agent changes a run journals before they reach a receipt. The run marks change `n` with
 * markAgentChange inside the transaction that makes the change's write, so the mark commits or rolls back with it.
 * Recovery and the live receipt flush keep only marked changes, then clear the marks in the transaction that
 * records the receipt: a change journaled before a crash that stopped its write never lands on a receipt.
 */

export const AGENT_CHANGE_MARK_RUN_ID_MAX = 120;

function checkRunId(runId: string): void {
  if (typeof runId !== "string" || runId.length === 0 || runId.length > AGENT_CHANGE_MARK_RUN_ID_MAX) {
    throw new Error(`run id must be 1 to ${AGENT_CHANGE_MARK_RUN_ID_MAX} characters`);
  }
}

/**
 * Marks change `n` (a positive integer) of a run as committed. Inside an open transaction it is part of that
 * transaction and rolls back with it; with none it commits alone. Marking the same change again does nothing.
 */
export function markAgentChange(store: Store, runId: string, n: number): void {
  checkRunId(runId);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("change number must be a positive integer");
  store.ensureAgentFirstTables();
  store.prepare("INSERT OR IGNORE INTO agent_change_marks (workspace_id, run_id, n, created_at) VALUES (:workspace, ?, ?, ?)").run(runId, n, nowIso());
}

/** The numbers of a run's changes whose writes committed and that no receipt has taken yet. */
export function agentChangeMarks(store: Store, runId: string): Set<number> {
  checkRunId(runId);
  store.ensureAgentFirstTables();
  const rows = store.prepare("SELECT n FROM agent_change_marks WHERE workspace_id=:workspace AND run_id=? ORDER BY n").all(runId) as { n: number | bigint }[];
  return new Set(rows.map((r) => Number(r.n)));
}

/** Removes a run's marks; call it in the transaction that records the run's receipt. Returns how many it removed. */
export function clearAgentChangeMarks(store: Store, runId: string): number {
  checkRunId(runId);
  store.ensureAgentFirstTables();
  return Number(store.prepare("DELETE FROM agent_change_marks WHERE workspace_id=:workspace AND run_id=?").run(runId).changes);
}
