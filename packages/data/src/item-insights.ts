import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MediaRef, StashItem } from "@stash/schema";

/**
 * Derived visual understanding of items (palette, caption, embedding), kept beside the items and never in item JSON.
 * Additive and versioned like generation-follow: a release that predates it ignores these objects, and the
 * `AFTER DELETE ON items` trigger keeps them clean for every delete path, including undo's raw SQL deletes and an
 * older release that knows nothing about insights.
 *
 * Library items live outside the database; their rows use the reserved scope id LIBRARY_INSIGHT_SCOPE.
 */
export const ITEM_INSIGHTS_VERSION = "item-insights-v1";
export const LIBRARY_INSIGHT_SCOPE = "library:shared";

const OBJECTS: Array<[type: "table" | "index" | "trigger", name: string, sql: string]> = [
  ["table", "item_insights", `CREATE TABLE item_insights (
  workspace_id TEXT NOT NULL, item_id TEXT NOT NULL, media_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','ready','partial','failed','unsupported')),
  version INTEGER NOT NULL,
  pixels_json TEXT, caption_json TEXT, embedding BLOB, embed_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  lease_token TEXT, lease_until INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, item_id)
)`],
  ["index", "item_insights_due", `CREATE INDEX item_insights_due ON item_insights(next_at) WHERE status IN ('pending','partial')`],
  ["table", "item_field_marks", `CREATE TABLE item_field_marks (
  workspace_id TEXT NOT NULL, item_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('title','tags','colors','summary','dimensions')),
  cleared_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, item_id, field)
)`],
  ["table", "item_insights_revision", `CREATE TABLE item_insights_revision (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL)`],
  ["trigger", "item_insights_rev_in", `CREATE TRIGGER item_insights_rev_in AFTER INSERT ON item_insights BEGIN UPDATE item_insights_revision SET rev = rev + 1 WHERE id = 1; END`],
  ["trigger", "item_insights_rev_up", `CREATE TRIGGER item_insights_rev_up AFTER UPDATE OF media_key, status, version, pixels_json, caption_json, embedding ON item_insights BEGIN UPDATE item_insights_revision SET rev = rev + 1 WHERE id = 1; END`],
  ["trigger", "item_insights_rev_out", `CREATE TRIGGER item_insights_rev_out AFTER DELETE ON item_insights BEGIN UPDATE item_insights_revision SET rev = rev + 1 WHERE id = 1; END`],
  ["trigger", "item_field_marks_rev_in", `CREATE TRIGGER item_field_marks_rev_in AFTER INSERT ON item_field_marks BEGIN UPDATE item_insights_revision SET rev = rev + 1 WHERE id = 1; END`],
  ["trigger", "item_field_marks_rev_out", `CREATE TRIGGER item_field_marks_rev_out AFTER DELETE ON item_field_marks BEGIN UPDATE item_insights_revision SET rev = rev + 1 WHERE id = 1; END`],
  ["trigger", "items_insights_cleanup", `CREATE TRIGGER items_insights_cleanup AFTER DELETE ON items BEGIN
  DELETE FROM item_insights WHERE workspace_id = OLD.workspace_id AND item_id = OLD.id;
END`],
  // Smart boards (smart-boards.ts): an ordinary boards row plus its rule, bound to that row by its created_at so a
  // board made again under the same id never inherits it. No trigger or key ties these to boards: a board delete that
  // is undone puts back only board and save rows, and the rule, pins and excludes must still be here when it does.
  ["table", "smart_boards", `CREATE TABLE smart_boards (
  workspace_id TEXT NOT NULL, board_id TEXT NOT NULL, board_created_at TEXT NOT NULL,
  rule_json TEXT NOT NULL, vector BLOB, vector_key TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, board_id)
)`],
  ["table", "smart_board_picks", `CREATE TABLE smart_board_picks (
  workspace_id TEXT NOT NULL, board_id TEXT NOT NULL, item_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('pin','exclude')), at TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, board_id, item_id)
)`],
  // Inbox (inbox.ts): items the owner hid from "On no board". Kept across an item delete so its undo brings it back hidden.
  ["table", "inbox_dismissals", `CREATE TABLE inbox_dismissals (
  workspace_id TEXT NOT NULL, item_id TEXT NOT NULL, dismissed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, item_id)
)`],
  // Owner board deletions (board-deletions.ts): the exact changes each one made, so its undo restores those rows.
  ["table", "board_deletions", `CREATE TABLE board_deletions (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, created_by TEXT NOT NULL,
  changes_json TEXT NOT NULL, impact_json TEXT NOT NULL, created_at TEXT NOT NULL, undone_at TEXT,
  PRIMARY KEY (workspace_id, id)
)`],
];
const DDL = OBJECTS.map(([, , sql]) => `${sql};`).join("\n");
export const ITEM_INSIGHTS_DIGEST = createHash("sha256").update(DDL).digest("hex");
const ifNotExists = (sql: string) => sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /, "CREATE $1 IF NOT EXISTS ");
const norm = (sql: string) => sql.replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ").trim();

/** Every insight object present, exactly as the migration made it, plus its receipt. */
export function hasItemInsightsSchema(db: DatabaseSync): boolean {
  const get = db.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?");
  for (const [type, name, sql] of OBJECTS) {
    const row = get.get(type, name);
    if (typeof row?.sql !== "string" || norm(row.sql) !== norm(sql)) return false;
  }
  const receipt = db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(ITEM_INSIGHTS_VERSION);
  const rev = db.prepare("SELECT count(*) n FROM item_insights_revision WHERE id=1").get();
  return receipt?.receipt_digest === ITEM_INSIGHTS_DIGEST && rev?.n === 1;
}

/** "none" when no insight object or receipt exists, "full" when all exist and match, else "partial". */
export function itemInsightsState(db: DatabaseSync): "none" | "full" | "partial" {
  const names = OBJECTS.map(([, name]) => name);
  const found = db.prepare(`SELECT count(*) n FROM sqlite_schema WHERE name IN (${names.map(() => "?").join(",")})`).get(...names)?.n;
  const receipt = db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(ITEM_INSIGHTS_VERSION)?.n;
  if (found === 0 && receipt === 0) return "none";
  return hasItemInsightsSchema(db) ? "full" : "partial";
}

export function verifyItemInsightsSchema(db: DatabaseSync): void {
  if (!hasItemInsightsSchema(db)) throw new Error("item-insights objects or receipt missing or different");
}

/** Run inside the caller's transaction. Idempotent. */
export function applyItemInsightsSchema(db: DatabaseSync): void {
  const get = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name=?");
  for (const [type, name, sql] of OBJECTS) {
    const row = get.get(name);
    if (row && (row.type !== type || typeof row.sql !== "string" || norm(row.sql) !== norm(sql))) throw new Error(`item-insights object ${name} exists and differs; refusing`);
  }
  for (const [, , sql] of OBJECTS) db.exec(ifNotExists(sql));
  db.exec("INSERT OR IGNORE INTO item_insights_revision VALUES (1, 0)");
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(ITEM_INSIGHTS_VERSION, new Date().toISOString(), ITEM_INSIGHTS_DIGEST, "");
  verifyItemInsightsSchema(db);
}

/** When the insights migration was applied (ISO), or null. Items created before it count as backlog. */
export function itemInsightsAppliedAt(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT applied_at FROM schema_migrations WHERE version=?").get(ITEM_INSIGHTS_VERSION);
  return typeof row?.applied_at === "string" ? row.applied_at : null;
}

// ---- rows ----

/**
 * Short synchronous write transaction. Standalone (no store import) so the offline migration CLI can load this
 * file; inside an open transaction it nests as a savepoint, else it takes the write lock up front.
 */
let spSeq = 0;
function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction, name = `insights_sp_${++spSeq}`;
  db.exec(nested ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec(nested ? `RELEASE ${name}` : "COMMIT");
    return out;
  } catch (e) {
    try { db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : "ROLLBACK"); } catch { /* already ended */ }
    throw e;
  }
}

export type InsightRowStatus = "pending" | "ready" | "partial" | "failed" | "unsupported";
export interface PixelFeatures {
  width: number;
  height: number;
  palette: Array<{ hex: string; weight: number }>;
  descriptor: number[];
  dhash: string;
}
export interface CaptionFeatures { title: string; caption: string; tags: string[] }
export interface InsightRow {
  scope: string;
  itemId: string;
  mediaKey: string;
  status: InsightRowStatus;
  version: number;
  pixels: PixelFeatures | null;
  caption: CaptionFeatures | null;
  embedding: Float32Array | null;
  embedKey: string | null;
  attempts: number;
  nextAt: number;
  lastError: string | null;
  updatedAt: number;
}

type Row = Record<string, unknown>;
const parse = <T>(v: unknown): T | null => {
  if (typeof v !== "string") return null;
  try { return JSON.parse(v) as T; } catch { return null; }
};
export const embeddingToBlob = (v: ArrayLike<number>): Uint8Array => new Uint8Array(Float32Array.from(v).buffer);
export const blobToEmbedding = (v: unknown): Float32Array | null => {
  if (!(v instanceof Uint8Array) || v.byteLength % 4) return null;
  return new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
};
export function toInsightRow(r: Row): InsightRow {
  return {
    scope: String(r.workspace_id), itemId: String(r.item_id), mediaKey: String(r.media_key),
    status: r.status as InsightRowStatus, version: Number(r.version),
    pixels: parse<PixelFeatures>(r.pixels_json), caption: parse<CaptionFeatures>(r.caption_json),
    embedding: blobToEmbedding(r.embedding), embedKey: (r.embed_key as string | null) ?? null,
    attempts: Number(r.attempts), nextAt: Number(r.next_at), lastError: (r.last_error as string | null) ?? null,
    updatedAt: Number(r.updated_at),
  };
}

const COLS = "workspace_id, item_id, media_key, status, version, pixels_json, caption_json, embedding, embed_key, attempts, next_at, last_error, updated_at";

/** Reads go through the identity database directly: the read boundary already authorised the scope. */
export function readInsightRevision(db: DatabaseSync): number {
  try { return Number(db.prepare("SELECT rev FROM item_insights_revision WHERE id=1").get()?.rev ?? -1); }
  catch { return -1; }
}

/** Change stamps for every row of a scope: a cache re-reads only rows whose stamp moved. */
export function readInsightStamps(db: DatabaseSync, scope: string): { itemId: string; stamp: string }[] {
  return db.prepare("SELECT item_id, updated_at, status FROM item_insights WHERE workspace_id=?").all(scope)
    .map((r) => ({ itemId: String(r.item_id), stamp: `${String(r.updated_at)}:${String(r.status)}` }));
}

/** One workspace item's stored JSON (the worker and read projections parse what they need), or null. */
export function readItemJson(db: DatabaseSync, scope: string, itemId: string): string | null {
  const r = db.prepare("SELECT json FROM items WHERE workspace_id=? AND id=?").get(scope, itemId);
  return r ? String(r.json) : null;
}

/** Workspace items of every workspace created at or after `since` (ISO; "" for all), for discovery. */
/** One page of items created at or after `since`, in rowid order after `afterRowid` (discovery reads in small pages). */
export function readItemsPage(db: DatabaseSync, since: string, afterRowid: number, limit: number): { rowid: number; scope: string; json: string }[] {
  return db.prepare("SELECT rowid, workspace_id, json FROM items WHERE rowid > ? AND created_at >= ? ORDER BY rowid LIMIT ?").all(afterRowid, since, limit)
    .map((r) => ({ rowid: Number(r.rowid), scope: String(r.workspace_id), json: String(r.json) }));
}
/** What discovery compares, without pixels or the embedding. */
export interface InsightMeta { status: InsightRowStatus; mediaKey: string; version: number; embedKey: string | null; caption: CaptionFeatures | null }
export function readInsightMeta(db: DatabaseSync, scope: string, itemId: string): InsightMeta | null {
  const r = db.prepare("SELECT status, media_key, version, embed_key, caption_json FROM item_insights WHERE workspace_id=? AND item_id=?").get(scope, itemId);
  if (!r) return null;
  let caption: InsightMeta["caption"] = null;
  try { caption = r.caption_json ? JSON.parse(String(r.caption_json)) : null; } catch { caption = null; }
  return { status: r.status as InsightRowStatus, mediaKey: String(r.media_key), version: Number(r.version), embedKey: (r.embed_key as string | null) ?? null, caption };
}
export function readItemsCreatedSince(db: DatabaseSync, since: string): { scope: string; json: string }[] {
  return db.prepare("SELECT workspace_id, json FROM items WHERE created_at >= ?").all(since).map((r) => ({ scope: String(r.workspace_id), json: String(r.json) }));
}

/** A ready row whose document text changed (an owner title): embed again, keeping pixels and caption. */
/** Embeds a ready row again. `drop` also clears its embedding (made by another model, so not comparable meanwhile). */
export function requeueInsightEmbedding(db: DatabaseSync, scope: string, itemId: string, mediaKey: string, now = Date.now(), drop = false): boolean {
  return Number(db.prepare(`UPDATE item_insights SET status='partial', next_at=0, attempts=0, updated_at=?${drop ? ", embedding=NULL, embed_key=NULL" : ""} WHERE workspace_id=? AND item_id=? AND status='ready' AND media_key=?`)
    .run(now, scope, itemId, mediaKey).changes) > 0;
}

/** The leased item no longer exists (or has no media): its row goes, only while this lease still holds it. */
export function dropLeasedInsight(db: DatabaseSync, lease: InsightLease): void {
  db.prepare("DELETE FROM item_insights WHERE workspace_id=? AND item_id=? AND lease_token=?").run(lease.scope, lease.itemId, lease.token);
}

export function readInsightRows(db: DatabaseSync, scope: string): InsightRow[] {
  return db.prepare(`SELECT ${COLS} FROM item_insights WHERE workspace_id=?`).all(scope).map(toInsightRow);
}

export function readInsightRow(db: DatabaseSync, scope: string, itemId: string): InsightRow | null {
  const r = db.prepare(`SELECT ${COLS} FROM item_insights WHERE workspace_id=? AND item_id=?`).get(scope, itemId);
  return r ? toInsightRow(r) : null;
}

export function readFieldMarks(db: DatabaseSync, scope: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of db.prepare("SELECT item_id, field FROM item_field_marks WHERE workspace_id=?").all(scope)) {
    const id = String(r.item_id);
    let s = out.get(id);
    if (!s) out.set(id, (s = new Set()));
    s.add(String(r.field));
  }
  return out;
}

/** The owner cleared a field on purpose: automatic values never fill it again. */
export function markFieldsCleared(db: DatabaseSync, scope: string, itemId: string, fields: string[]): void {
  if (!fields.length) return;
  const ins = db.prepare("INSERT OR IGNORE INTO item_field_marks VALUES (?,?,?,?)");
  runInTransaction(db, () => { for (const f of fields) ins.run(scope, itemId, f, Date.now()); });
}

/** The owner set a value again: a later clear is a new decision. */
export function unmarkFields(db: DatabaseSync, scope: string, itemId: string, fields: string[]): void {
  if (!fields.length) return;
  const del = db.prepare("DELETE FROM item_field_marks WHERE workspace_id=? AND item_id=? AND field=?");
  runInTransaction(db, () => { for (const f of fields) del.run(scope, itemId, f); });
}

/**
 * Makes sure an item has a row for its current media. A new media key resets the row to pending (re-analysis);
 * the same key leaves it alone. Returns true when the row is new or was reset.
 */
export function enqueueInsight(db: DatabaseSync, scope: string, itemId: string, mediaKey: string, version: number, now = Date.now()): boolean {
  const res = db.prepare(`INSERT INTO item_insights (workspace_id, item_id, media_key, status, version, created_at, updated_at)
    VALUES (?,?,?, 'pending', ?, ?, ?)
    ON CONFLICT(workspace_id, item_id) DO UPDATE SET media_key=excluded.media_key, status='pending', version=excluded.version,
      pixels_json=NULL, caption_json=NULL, embedding=NULL, embed_key=NULL, attempts=0, next_at=0, last_error=NULL,
      lease_token=NULL, lease_until=NULL, updated_at=excluded.updated_at
    WHERE item_insights.media_key IS NOT excluded.media_key OR item_insights.version < excluded.version`)
    .run(scope, itemId, mediaKey, version, now, now);
  return Number(res.changes) > 0;
}

/** The one picture an item is analysed by: an image's own, otherwise the poster or cover, and motion itself last. */
export function insightRef(item: StashItem): MediaRef | null {
  const p = item.payload as Record<string, unknown>;
  const ref = (v: unknown) => (v && typeof v === "object" && "root" in v ? (v as MediaRef) : null);
  if (item.kind === "image") return ref(p.media) ?? item.cover?.media ?? null;
  return ref(p.poster) ?? item.cover?.media ?? (["video", "gif", "motion"].includes(item.kind) ? ref(p.media) : null);
}

/**
 * The item's picture changed where its new media key cannot be worked out (an undo in this package): its results go
 * now, and the empty key never matches, so the worker takes the row up again under the right one. Only an existing
 * row is reset; an item without one is left to discovery.
 */
export function resetInsight(db: DatabaseSync, scope: string, itemId: string, now = Date.now()): boolean {
  return Number(db.prepare(`UPDATE item_insights SET media_key='', status='pending', pixels_json=NULL, caption_json=NULL, embedding=NULL,
    embed_key=NULL, attempts=0, next_at=0, last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=? WHERE workspace_id=? AND item_id=?`).run(now, scope, itemId).changes) > 0;
}

/** Removes one item's insight (its picture is gone: there is nothing left to describe). */
export function deleteInsight(db: DatabaseSync, scope: string, itemId: string): boolean {
  return Number(db.prepare("DELETE FROM item_insights WHERE workspace_id=? AND item_id=?").run(scope, itemId).changes) > 0;
}
/** Library rows whose item is gone from the library are dropped. */
export function pruneInsights(db: DatabaseSync, scope: string, keep: Set<string>): number {
  const ids = db.prepare("SELECT item_id FROM item_insights WHERE workspace_id=?").all(scope).map((r) => String(r.item_id)).filter((id) => !keep.has(id));
  if (!ids.length) return 0;
  const del = db.prepare("DELETE FROM item_insights WHERE workspace_id=? AND item_id=?");
  runInTransaction(db, () => { for (const id of ids) del.run(scope, id); });
  return ids.length;
}

export interface InsightLease { scope: string; itemId: string; mediaKey: string; version: number; token: string; attempts: number; row: InsightRow }

/**
 * Claims the next due row (pending, or partial with a stage left) whose lease is free or expired.
 * One short synchronous transaction; two claimers never hold the same row.
 */
export function claimInsight(db: DatabaseSync, leaseMs: number, opts: { now?: number; scopes?: string[] } = {}): InsightLease | null {
  const now = opts.now ?? Date.now();
  return runInTransaction(db, () => {
    const filter = opts.scopes ? ` AND workspace_id IN (${opts.scopes.map(() => "?").join(",") || "NULL"})` : "";
    const r = db.prepare(`SELECT ${COLS} FROM item_insights WHERE status IN ('pending','partial') AND next_at <= ?
      AND (lease_until IS NULL OR lease_until < ?)${filter} ORDER BY workspace_id = '${LIBRARY_INSIGHT_SCOPE}', next_at, updated_at LIMIT 1`).get(now, now, ...(opts.scopes ?? []));
    if (!r) return null;
    const token = randomUUID();
    db.prepare("UPDATE item_insights SET lease_token=?, lease_until=?, attempts=attempts+1 WHERE workspace_id=? AND item_id=?")
      .run(token, now + leaseMs, r.workspace_id as string, r.item_id as string);
    const row = toInsightRow(r);
    return { scope: row.scope, itemId: row.itemId, mediaKey: row.mediaKey, version: row.version, token, attempts: row.attempts + 1, row };
  });
}

/** Extends a held lease. False when the lease was lost (expired and taken, or the row was reset or deleted). */
export function heartbeatInsight(db: DatabaseSync, lease: InsightLease, leaseMs: number, now = Date.now()): boolean {
  const res = db.prepare("UPDATE item_insights SET lease_until=? WHERE workspace_id=? AND item_id=? AND lease_token=? AND media_key=?")
    .run(now + leaseMs, lease.scope, lease.itemId, lease.token, lease.mediaKey);
  return Number(res.changes) === 1;
}

export interface InsightPublish {
  status: InsightRowStatus;
  pixels?: PixelFeatures | null;
  caption?: CaptionFeatures | null;
  embedding?: ArrayLike<number> | null;
  embedKey?: string | null;
  nextAt?: number;
  lastError?: string | null;
}

/**
 * Fenced publish: writes only while this lease still holds the row for the same media and version. Fields left
 * undefined keep their stored value. Returns false when fenced out (someone else owns the row now).
 */
export function publishInsight(db: DatabaseSync, lease: InsightLease, p: InsightPublish, now = Date.now()): boolean {
  const sets = ["status=?", "lease_token=NULL", "lease_until=NULL", "updated_at=?"];
  const vals: Array<string | number | Uint8Array | null> = [p.status, now];
  if (p.pixels !== undefined) { sets.push("pixels_json=?"); vals.push(p.pixels ? JSON.stringify(p.pixels) : null); }
  if (p.caption !== undefined) { sets.push("caption_json=?"); vals.push(p.caption ? JSON.stringify(p.caption) : null); }
  if (p.embedding !== undefined) { sets.push("embedding=?"); vals.push(p.embedding ? embeddingToBlob(p.embedding) : null); }
  if (p.embedKey !== undefined) { sets.push("embed_key=?"); vals.push(p.embedKey); }
  if (p.nextAt !== undefined) { sets.push("next_at=?"); vals.push(p.nextAt); }
  if (p.lastError !== undefined) { sets.push("last_error=?"); vals.push(p.lastError ? p.lastError.slice(0, 300) : null); }
  if (p.status === "ready" || p.status === "unsupported" || p.status === "failed") { sets.push("attempts=0"); }
  const res = db.prepare(`UPDATE item_insights SET ${sets.join(", ")} WHERE workspace_id=? AND item_id=? AND lease_token=? AND media_key=? AND version=?`)
    .run(...vals, lease.scope, lease.itemId, lease.token, lease.mediaKey, lease.version);
  return Number(res.changes) === 1;
}

/** Gives a lease back without changing results (shutdown). */
export function releaseInsight(db: DatabaseSync, lease: InsightLease): void {
  db.prepare("UPDATE item_insights SET lease_token=NULL, lease_until=NULL, attempts=max(attempts-1,0) WHERE workspace_id=? AND item_id=? AND lease_token=?")
    .run(lease.scope, lease.itemId, lease.token);
}

export interface InsightCounts { pending: number; ready: number; partial: number; failed: number; unsupported: number; total: number }
export function countInsights(db: DatabaseSync, scope: string): InsightCounts {
  const out: InsightCounts = { pending: 0, ready: 0, partial: 0, failed: 0, unsupported: 0, total: 0 };
  for (const r of db.prepare("SELECT status, count(*) n FROM item_insights WHERE workspace_id=? GROUP BY status").all(scope)) {
    const s = r.status as InsightRowStatus;
    if (s in out) { out[s] = Number(r.n); out.total += Number(r.n); }
  }
  return out;
}
