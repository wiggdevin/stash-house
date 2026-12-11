import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const GENERATION_APPROVAL_VERSION = "generation-approval-v1";
const INDEX = "generation_jobs_approval";
// Older databases may contain corrupt legacy job JSON. Index only approvals that can actually be read.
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

/** Caller owns the transaction. Legacy jobs with no key are unaffected. */
export function applyGenerationApprovalSchema(db: DatabaseSync): void {
  db.exec(DDL.replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS "));
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)")
    .run(GENERATION_APPROVAL_VERSION, new Date().toISOString(), GENERATION_APPROVAL_DIGEST, "");
  verifyGenerationApprovalSchema(db);
}
