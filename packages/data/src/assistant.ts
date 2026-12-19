import { randomUUID } from "node:crypto";
import type { Store } from "./store";

export const ASSISTANT_SCHEMA = `CREATE TABLE IF NOT EXISTS assistant_usage (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, credential_id TEXT NOT NULL, day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0, saves INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (workspace_id,credential_id,day),
  FOREIGN KEY (workspace_id,user_id,credential_id) REFERENCES credentials(workspace_id,user_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS assistant_save_claims (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, credential_id TEXT NOT NULL, key TEXT NOT NULL,
  claim_id TEXT NOT NULL, item_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id,credential_id,key),
  FOREIGN KEY (workspace_id,user_id,credential_id) REFERENCES credentials(workspace_id,user_id,id) ON DELETE CASCADE
);`;
export const ASSISTANT_REPLAY_MS = 24 * 60 * 60_000, ASSISTANT_CLAIM_STALE_MS = 2 * 60_000;
const W = "workspace_id=:workspace AND user_id=:actor AND credential_id=?", dayOf = (now: Date) => now.toISOString().slice(0, 10);

function countField(store: Store, id: string, field: "calls" | "saves", cap: number, now: Date): boolean {
  store.ensureAssistantTables();
  const day = dayOf(now);
  store.prepare("INSERT OR IGNORE INTO assistant_usage (workspace_id,user_id,credential_id,day) VALUES (:workspace,:actor,?,?)").run(id, day);
  return store.prepare(`UPDATE assistant_usage SET ${field}=${field}+1 WHERE ${W} AND day=? AND ${field}<?`).run(id, day, cap).changes === 1;
}

export function assistantUsageToday(store: Store, id: string, now = new Date()): { calls: number; saves: number } {
  store.ensureAssistantTables();
  const r = store.prepare(`SELECT calls,saves FROM assistant_usage WHERE ${W} AND day=?`).get(id, dayOf(now)) as { calls: number; saves: number } | undefined;
  return { calls: Number(r?.calls ?? 0), saves: Number(r?.saves ?? 0) };
}
export const countAssistantCall = (store: Store, id: string, cap: number, now = new Date()) => countField(store, id, "calls", cap, now);
export const countAssistantSave = (store: Store, id: string, cap: number, now = new Date()) => countField(store, id, "saves", cap, now);

type SaveClaim = { state: "claimed"; claimId: string } | { state: "done"; itemId: string } | { state: "busy" };
export function claimAssistantSave(store: Store, id: string, key: string, now = new Date()): SaveClaim {
  store.ensureAssistantTables();
  return store.transaction(() => {
    const claimId = randomUUID(), at = now.toISOString();
    if (store.prepare("INSERT OR IGNORE INTO assistant_save_claims (workspace_id,user_id,credential_id,key,claim_id,item_id,created_at) VALUES (:workspace,:actor,?,?,?,NULL,?)").run(id, key, claimId, at).changes === 1)
      return { state: "claimed" as const, claimId };
    const row = store.prepare(`SELECT claim_id,item_id,created_at FROM assistant_save_claims WHERE ${W} AND key=?`).get(id, key) as { claim_id: string; item_id: string | null; created_at: string } | undefined;
    if (!row) return { state: "busy" as const };
    const age = now.getTime() - Date.parse(row.created_at);
    if (row.item_id !== null && age < ASSISTANT_REPLAY_MS && store.getItem(row.item_id)) return { state: "done" as const, itemId: row.item_id };
    if (row.item_id === null && age < ASSISTANT_CLAIM_STALE_MS) return { state: "busy" as const };
    const taken = store.prepare(`UPDATE assistant_save_claims SET claim_id=?, item_id=NULL, created_at=? WHERE ${W} AND key=? AND claim_id=?`).run(claimId, at, id, key, row.claim_id);
    return taken.changes === 1 ? { state: "claimed" as const, claimId } : { state: "busy" as const };
  });
}

export const completeAssistantClaim = (store: Store, id: string, key: string, claimId: string, itemId: string, now = new Date()): boolean =>
  store.prepare(`UPDATE assistant_save_claims SET item_id=?, created_at=? WHERE ${W} AND key=? AND claim_id=? AND item_id IS NULL`).run(itemId, now.toISOString(), id, key, claimId).changes === 1;

export const releaseAssistantClaim = (store: Store, id: string, key: string, claimId: string): void => {
  store.ensureAssistantTables();
  store.prepare(`DELETE FROM assistant_save_claims WHERE ${W} AND key=? AND claim_id=? AND item_id IS NULL`).run(id, key, claimId);
};

export const assistantClaimExists = (store: Store, id: string, key: string): boolean =>
  (store.ensureAssistantTables(), !!store.prepare(`SELECT 1 FROM assistant_save_claims WHERE ${W} AND key=?`).get(id, key));
