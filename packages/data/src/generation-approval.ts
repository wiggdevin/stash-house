import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store";

export const GENERATION_APPROVAL_VERSION = "generation-approval-v1";
const INDEX = "generation_jobs_approval";
export const GENERATION_APPROVAL_KEY_SQL = "CASE WHEN json_valid(json) THEN json_extract(json, '$.approvalKey') END";
const DDL = `CREATE UNIQUE INDEX ${INDEX}
  ON generation_jobs(workspace_id, requester_id, ${GENERATION_APPROVAL_KEY_SQL})
  WHERE ${GENERATION_APPROVAL_KEY_SQL} IS NOT NULL`;
export const GENERATION_APPROVAL_DIGEST = createHash("sha256").update(DDL).digest("hex");

export function hasGenerationApprovalSchema(db: DatabaseSync): boolean {
  const index = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(INDEX);
  const receipt = db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(GENERATION_APPROVAL_VERSION);
  return index?.sql === DDL && receipt?.receipt_digest === GENERATION_APPROVAL_DIGEST;
}

export function verifyGenerationApprovalSchema(db: DatabaseSync): void {
  if (!hasGenerationApprovalSchema(db)) throw new Error("generation-approval index or receipt missing or different");
}

export function applyGenerationApprovalSchema(db: DatabaseSync): void {
  db.exec(DDL.replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS "));
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(GENERATION_APPROVAL_VERSION, new Date().toISOString(), GENERATION_APPROVAL_DIGEST, "");
  verifyGenerationApprovalSchema(db);
}

type Row = Record<string, unknown>;

export interface GenerationApprovalRecord<TQuote = Record<string, unknown>> {
  key: string;
  workspaceId: string;
  quote: TQuote;
  retiredBy: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface SaveApprovalRecordInput<TQuote = Record<string, unknown>> {
  key: string;
  quote: TQuote;
  expiresAt: string;
  createdAt?: string;
}

export function saveApprovalRecord<TQuote = Record<string, unknown>>(
  store: Store,
  input: SaveApprovalRecordInput<TQuote>,
): GenerationApprovalRecord<TQuote> {
  store.ensureAgentFirstTables();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const res = store
    .prepare(
      `INSERT INTO generation_approval_records (key, workspace_id, quote_json, retired_by, expires_at, created_at)
       VALUES (?, :workspace, ?, NULL, ?, ?)
       ON CONFLICT(key) DO UPDATE SET quote_json = excluded.quote_json, expires_at = excluded.expires_at
       WHERE workspace_id = :workspace`,
    )
    .run(input.key, JSON.stringify(input.quote), input.expiresAt, createdAt);
  if (Number(res.changes) === 0) throw new Error("approval key belongs to another workspace");
  return {
    key: input.key,
    workspaceId: store.scope.workspaceId,
    quote: input.quote,
    retiredBy: null,
    expiresAt: input.expiresAt,
    createdAt,
  };
}

export function getApprovalRecord<TQuote = Record<string, unknown>>(
  store: Store,
  key: string,
): GenerationApprovalRecord<TQuote> | null {
  store.ensureAgentFirstTables();
  const row = store
    .prepare(
      "SELECT key, workspace_id, quote_json, retired_by, expires_at, created_at FROM generation_approval_records WHERE workspace_id = :workspace AND key = ?",
    )
    .get(key) as Row | undefined;
  if (!row) return null;
  return {
    key: String(row.key),
    workspaceId: String(row.workspace_id),
    quote: JSON.parse(String(row.quote_json)) as TQuote,
    retiredBy: row.retired_by == null ? null : String(row.retired_by),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
  };
}

export function findApprovalRetiredBy<TQuote = Record<string, unknown>>(
  store: Store,
  retiredBy: string,
): GenerationApprovalRecord<TQuote> | null {
  store.ensureAgentFirstTables();
  const row = store
    .prepare(
      "SELECT key, workspace_id, quote_json, retired_by, expires_at, created_at FROM generation_approval_records WHERE workspace_id = :workspace AND retired_by = ? LIMIT 1",
    )
    .get(retiredBy) as Row | undefined;
  if (!row) return null;
  return {
    key: String(row.key),
    workspaceId: String(row.workspace_id),
    quote: JSON.parse(String(row.quote_json)) as TQuote,
    retiredBy: row.retired_by == null ? null : String(row.retired_by),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
  };
}

export function retireApprovalRecord(store: Store, key: string, retiredBy: string): boolean {
  store.ensureAgentFirstTables();
  const res = store
    .prepare(
      "UPDATE generation_approval_records SET retired_by = ? WHERE workspace_id = :workspace AND key = ? AND retired_by IS NULL",
    )
    .run(retiredBy, key);
  return Number(res.changes) > 0;
}

export function pruneExpiredApprovals(store: Store, now: string | Date = new Date()): number {
  store.ensureAgentFirstTables();
  const cutoff = typeof now === "string" ? now : now.toISOString();
  const res = store
    .prepare("DELETE FROM generation_approval_records WHERE workspace_id = :workspace AND expires_at <= ?")
    .run(cutoff);
  return Number(res.changes);
}
