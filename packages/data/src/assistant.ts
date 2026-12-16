/**
 * Assistant library connection storage (Spec 3A, 2026-12-15): per-credential daily counters and atomic save claims.
 *
 * Two additive tables, created with `CREATE TABLE IF NOT EXISTS` the first time they are used on a database (fresh or
 * existing), the way the telemetry tables are. An older release never reads them. Rows are keyed by workspace and
 * credential like `credential_usage`, and go away with their credential.
 */
import { randomUUID } from "node:crypto";
import type { Store } from "./store";

export const ASSISTANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS assistant_usage (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL, day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0, saves INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id,credential_id,day),
  FOREIGN KEY (workspace_id,user_id,credential_id) REFERENCES credentials(workspace_id,user_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS assistant_save_claims (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL, key TEXT NOT NULL, claim_id TEXT NOT NULL,
  item_id TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id,credential_id,key),
  FOREIGN KEY (workspace_id,user_id,credential_id) REFERENCES credentials(workspace_id,user_id,id) ON DELETE CASCADE
);
`;

/** A finished claim answers repeats this long; an unfinished one blocks a second save this long, then is taken over. */
export const ASSISTANT_REPLAY_MS = 24 * 60 * 60_000;
export const ASSISTANT_CLAIM_STALE_MS = 2 * 60_000;

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

function touchRow(store: Store, id: string, now: Date): string {
  store.ensureAssistantTables();
  const day = dayOf(now);
  store.prepare("INSERT OR IGNORE INTO assistant_usage (workspace_id, user_id, credential_id, day) VALUES (:workspace, :actor, ?, ?)").run(id, day);
  return day;
}

/** Calls and saves this credential made today (UTC). */
export function assistantUsageToday(store: Store, id: string, now: Date = new Date()): { calls: number; saves: number } {
  store.ensureAssistantTables();
  const r = store.prepare("SELECT calls, saves FROM assistant_usage WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ?").get(id, dayOf(now)) as
    | { calls: number; saves: number }
    | undefined;
  return { calls: Number(r?.calls ?? 0), saves: Number(r?.saves ?? 0) };
}

/** Count one call against today's cap: one conditional UPDATE. False (nothing counted) when the cap is reached. */
export function countAssistantCall(store: Store, id: string, cap: number, now: Date = new Date()): boolean {
  const day = touchRow(store, id, now);
  return store.prepare("UPDATE assistant_usage SET calls = calls + 1 WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ? AND calls < ?").run(id, day, cap).changes === 1;
}

/** Count one save against today's cap: one conditional UPDATE. False when the cap is reached. */
export function countAssistantSave(store: Store, id: string, cap: number, now: Date = new Date()): boolean {
  const day = touchRow(store, id, now);
  return store.prepare("UPDATE assistant_usage SET saves = saves + 1 WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ? AND saves < ?").run(id, day, cap).changes === 1;
}

export type SaveClaim =
  | { state: "claimed"; claimId: string }
  | { state: "done"; itemId: string }
  | { state: "busy" };

/**
 * The replay claim of one save, in one transaction, before any quota or fetch. New key: the claim is ours. A finished
 * claim younger than 24 hours whose item still exists: `done`. An unfinished claim younger than 2 minutes: `busy`.
 * Anything older (a crash, an old save) or a finished claim whose item is gone is taken over by a conditional UPDATE,
 * so two takers cannot both win.
 */
export function claimAssistantSave(store: Store, id: string, key: string, now: Date = new Date()): SaveClaim {
  store.ensureAssistantTables();
  return store.transaction(() => {
    const claimId = randomUUID();
    const at = now.toISOString();
    const inserted = store
      .prepare("INSERT OR IGNORE INTO assistant_save_claims (workspace_id, user_id, credential_id, key, claim_id, item_id, created_at) VALUES (:workspace, :actor, ?, ?, ?, NULL, ?)")
      .run(id, key, claimId, at);
    if (inserted.changes === 1) return { state: "claimed" as const, claimId };
    const row = store.prepare("SELECT claim_id, item_id, created_at FROM assistant_save_claims WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND key = ?").get(id, key) as
      | { claim_id: string; item_id: string | null; created_at: string }
      | undefined;
    if (!row) return { state: "busy" as const };
    const age = now.getTime() - Date.parse(row.created_at);
    if (row.item_id !== null && age < ASSISTANT_REPLAY_MS && store.getItem(row.item_id)) return { state: "done" as const, itemId: row.item_id };
    if (row.item_id === null && age < ASSISTANT_CLAIM_STALE_MS) return { state: "busy" as const };
    const taken = store
      .prepare("UPDATE assistant_save_claims SET claim_id = ?, item_id = NULL, created_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND key = ? AND claim_id = ?")
      .run(claimId, at, id, key, row.claim_id);
    return taken.changes === 1 ? { state: "claimed" as const, claimId } : { state: "busy" as const };
  });
}

/** Mark our claim finished with its item (call inside the commit transaction). False when the claim is no longer ours. */
export function completeAssistantClaim(store: Store, id: string, key: string, claimId: string, itemId: string, now: Date = new Date()): boolean {
  return store
    .prepare("UPDATE assistant_save_claims SET item_id = ?, created_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND key = ? AND claim_id = ? AND item_id IS NULL")
    .run(itemId, now.toISOString(), id, key, claimId).changes === 1;
}

/** Drop our unfinished claim after a failed save. Another caller's claim is left alone. */
export function releaseAssistantClaim(store: Store, id: string, key: string, claimId: string): void {
  store.ensureAssistantTables();
  store.prepare("DELETE FROM assistant_save_claims WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND key = ? AND claim_id = ? AND item_id IS NULL").run(id, key, claimId);
}

/** Whether a claim row exists for this key (tests and the failure proof). */
export function assistantClaimExists(store: Store, id: string, key: string): boolean {
  store.ensureAssistantTables();
  return !!store.prepare("SELECT 1 FROM assistant_save_claims WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND key = ?").get(id, key);
}
