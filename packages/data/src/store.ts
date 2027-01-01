import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { SAVED_ITEMS_MAX, MADE_BOARD_ID, StashItemSchema, StoreScopeSchema, type Board, type Membership, type Save, type StashItem, type StoreScope } from "@stash/schema";
import { assertOutsideDataHome, defaultStorePath, requireMediaLayout } from "./config";
import { IDENTITY_SCHEMA } from "./auth-schema";
import { getLibrary } from "./library";
import { DRAFT_SQL } from "./drafts";
import { CANVAS_PHASE_VERSION, CANVAS_UPDATE_SCHEMA, SYNC_GRANT_SCHEMA, requireRunAuthorityShape, withMakeCanvasForeignKey } from "./canvas-schema";
import { WORKSPACE_SCHEMA, MEDIA_SCHEMA, ITEM_LOOKUP_INDEXES, STORE_PHASE_VERSION, TABLES_PHASE_VERSION, TENANT_TABLES } from "./workspace-schema";
import { applyGenerationFollowSchema } from "./generation-follow";
import { applyInspirationSchema, hasInspirationSchema } from "./inspiration-schema";
import { applyRestyleSchema, hasRestyleSchema } from "./restyle-schema";
import { applyGenerationApprovalSchema, hasGenerationApprovalSchema } from "./generation-approval";
import { applyItemInsightsSchema, hasItemInsightsSchema, itemInsightsState, markFieldsCleared, unmarkFields } from "./item-insights";
import { assertNotSmart, freshBoardCreatedAt } from "./smart-boards";
import { ASSISTANT_SCHEMA } from "./assistant";
import { ensureAgentFirstTables } from "./agent-first-schema";
import { ensureMotionTables } from "./motion-schema";
import { applyAssistantLedgerSchema, hasAssistantLedgerSchema } from "./assistant-ledger";
import { neighborIndex, nowIso, strictWorkspace, uid } from "./util";

const ASSISTANT_LEDGER_READY = new WeakSet<DatabaseSync>();
const ASSISTANT_READY = new WeakSet<DatabaseSync>(), AGENT_FIRST_READY = new WeakSet<DatabaseSync>(), MOTION_READY = new WeakSet<DatabaseSync>(), TX_DEPTH = new WeakMap<DatabaseSync, number>();
/**
 * Lazily created tables made inside a transaction this module opened: they count as ready for the rest of that
 * transaction, become ready for good when it commits, and are forgotten when the savepoint that made them rolls back.
 */
const PENDING_READY = new WeakMap<DatabaseSync, { ready: WeakSet<DatabaseSync>; depth: number }[]>();
const isReady = (db: DatabaseSync, ready: WeakSet<DatabaseSync>): boolean => ready.has(db) || (PENDING_READY.get(db)?.some((p) => p.ready === ready) ?? false);
function markReady(db: DatabaseSync, ready: WeakSet<DatabaseSync>): void {
  if (!db.isTransaction) { ready.add(db); return; }
  const depth = TX_DEPTH.get(db) ?? 0;
  if (depth === 0) return; // a transaction this module did not open: its end cannot be seen, so check again next time
  PENDING_READY.set(db, [...(PENDING_READY.get(db) ?? []), { ready, depth }]);
}

/** Text for any thrown value, never throwing itself (a value with no prototype, a message getter that throws). */
function messageOf(e: unknown): string {
  try { return e instanceof Error ? String(e.message) : String(e); } catch { /* fall through */ }
  try { return Object.prototype.toString.call(e); } catch { return "a value that cannot be described"; }
}

/**
 * SQLite rolled back, by itself, a transaction runInTransaction opened (disk full or another I/O error, a trigger's
 * RAISE(ROLLBACK)), and the error that did it never reached the wrapper: the code inside caught it. Nothing in the
 * transaction was saved.
 */
export class TransactionLostError extends Error {
  readonly code = "ERR_STASH_TRANSACTION_LOST";
  constructor() {
    super("SQLite rolled the transaction back before it ended (disk full, an I/O error or a trigger), so nothing in it was saved");
    this.name = "TransactionLostError";
  }
}

/**
 * Rolling back a transaction or one of its levels failed twice. `cause` is the error that made it roll back, and
 * `rollbackError` the rollback's own. Nothing in the transaction commits.
 */
export class TransactionRollbackError extends Error {
  readonly code = "ERR_STASH_ROLLBACK_FAILED";
  readonly rollbackError: unknown;
  constructor(error: unknown, rollbackError: unknown) {
    super(`rolling back failed (${messageOf(rollbackError)}) after: ${messageOf(error)}`, { cause: error });
    this.name = "TransactionRollbackError";
    this.rollbackError = rollbackError;
  }
}

/**
 * The error every running level of a transaction runInTransaction opened must end with, because nothing in that
 * transaction may commit any more: SQLite rolled it back by itself, or a level's rollback failed. Set by whoever
 * notices first, and cleared when the outermost level ends.
 */
const DOOMED = new WeakMap<DatabaseSync, unknown>();
/** Connections whose failed transaction could not be rolled back: rolled back before anything else runs outside a level. */
const STUCK = new WeakSet<DatabaseSync>();

/**
 * Nothing in the transaction the running levels opened may commit any more; they all end by throwing the first error
 * recorded here. If SQLite already ended the transaction, the levels get a deferred one that only rolls back, so what
 * they still write cannot commit statement by statement (deferred takes no lock, so it cannot fail on a busy database).
 */
function doom(db: DatabaseSync, error: unknown): unknown {
  if (!DOOMED.has(db)) DOOMED.set(db, error);
  PENDING_READY.delete(db);
  if (!db.isTransaction) { try { db.exec("BEGIN"); } catch { /* the store's own statements still refuse to run */ } }
  return DOOMED.get(db);
}

/**
 * Before a statement or a new level: inside the levels runInTransaction runs, throws once their transaction is doomed
 * or gone (SQLite rolled it back and the code that saw the error caught it). Outside them, first rolls back a
 * transaction a failed rollback left open.
 */
function assertTransactionUsable(db: DatabaseSync): void {
  if ((TX_DEPTH.get(db) ?? 0) === 0) {
    if (STUCK.has(db)) { if (db.isTransaction) db.exec("ROLLBACK"); STUCK.delete(db); }
    return;
  }
  if (DOOMED.has(db)) throw DOOMED.get(db);
  if (!db.isTransaction) throw doom(db, new TransactionLostError());
}

/** Runs one statement of the store: refused in a doomed transaction, and one that loses the transaction dooms it with its own error. */
function runStatement<T>(db: DatabaseSync, run: () => T): T {
  assertTransactionUsable(db);
  try { return run(); }
  catch (e) { throw (TX_DEPTH.get(db) ?? 0) > 0 && !db.isTransaction ? doom(db, e) : e; }
}

/** Runs a rollback, once more if it fails while the transaction is still open. Returns the error of the second failure. */
function rollBack(db: DatabaseSync, sql: string): unknown {
  let error: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { db.exec(sql); return undefined; } catch (e) { error = e; if (!db.isTransaction) return undefined; }
  }
  return error;
}

/** Level `depth` (1 and up) failed with `e`: rolls back its savepoint, or dooms the transaction. Returns the error to throw. */
function endFailedLevel(db: DatabaseSync, depth: number, name: string, e: unknown): unknown {
  if (!DOOMED.has(db)) {
    if (!db.isTransaction) return doom(db, e);
    const failed = rollBack(db, `ROLLBACK TO ${name}; RELEASE ${name}`);
    if (!db.isTransaction) return doom(db, e);
    if (failed !== undefined) {
      // Doomed before anything else runs, so nothing that could still throw lets the levels around commit.
      doom(db, e);
      DOOMED.set(db, new TransactionRollbackError(e, failed));
    }
  }
  if (DOOMED.has(db)) return DOOMED.get(db);
  // Tables made in the savepoint no longer exist.
  const kept = (PENDING_READY.get(db) ?? []).filter((p) => p.depth <= depth);
  if (kept.length) PENDING_READY.set(db, kept); else PENDING_READY.delete(db);
  return e;
}

/** The outermost level failed with `e`: rolls the transaction back. Returns the error to throw. */
function endFailedTransaction(db: DatabaseSync, e: unknown): unknown {
  const error = DOOMED.has(db) ? DOOMED.get(db) : e;
  PENDING_READY.delete(db);
  if (!db.isTransaction) return error;
  const failed = rollBack(db, "ROLLBACK");
  if (failed === undefined || !db.isTransaction) return error;
  STUCK.add(db); // first: nothing below may keep it from being rolled back before anything else runs
  return new TransactionRollbackError(error, failed);
}

/**
 * Runs `fn` in a transaction, or in a savepoint inside one this module opened, and commits or releases it.
 *
 * - When `fn` throws, its level rolls back and the error is thrown as it was, so a storage error keeps its `errcode`.
 * - A rollback that fails is run once more. If it fails again, the error is a TransactionRollbackError (its `cause` is
 *   the original error). Nothing in the transaction commits: a level's failure dooms the transaction, and the
 *   outermost level's leaves it open only until the next transaction or store statement rolls it back.
 * - SQLite may roll the whole transaction back by itself (disk full). No second rollback runs then. Whoever notices
 *   first (a level's end, a new level, a store statement) dooms the transaction: from then on every new level and
 *   store statement inside it is refused, what is still written goes into a transaction that only rolls back, and
 *   every level ends by throwing the error that lost it, even a level that caught it. When the code that saw that
 *   error caught it, the error is a TransactionLostError instead.
 * - Writes made straight on the connection, not through the store, between SQLite's rollback and the moment it is
 *   noticed commit on their own: no wrapper sees them.
 */
type TxHooks = { onCommit: (() => void)[]; onRollback: (() => void)[] };
const TX_HOOKS = new WeakMap<DatabaseSync, TxHooks[]>();
export function onTransactionCommit(db: DatabaseSync, fn: () => void): void {
  const stack = TX_HOOKS.get(db);
  if (!stack?.length) { fn(); return; }
  stack.at(-1)!.onCommit.push(fn);
}
export function onTransactionRollback(db: DatabaseSync, fn: () => void): void {
  const stack = TX_HOOKS.get(db);
  if (stack?.length) stack.at(-1)!.onRollback.push(fn);
}
function runTxHooks(fns: readonly (() => void)[], reverse = false): void {
  const list = reverse ? [...fns].reverse() : fns;
  for (const fn of list) { try { fn(); } catch {} }
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = TX_DEPTH.get(db) ?? 0, name = `stash_sp_${depth}`;
  assertTransactionUsable(db);
  db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
  TX_DEPTH.set(db, depth + 1);
  const stack = TX_HOOKS.get(db) ?? [];
  const frame: TxHooks = { onCommit: [], onRollback: [] };
  stack.push(frame);
  TX_HOOKS.set(db, stack);
  let settled = false;
  try {
    const out = fn();
    if (out instanceof Promise) throw new Error("transaction callbacks must be synchronous");
    assertTransactionUsable(db);
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
    stack.pop();
    TX_DEPTH.set(db, depth);
    settled = true;
    if (depth === 0) {
      DOOMED.delete(db);
      TX_HOOKS.delete(db);
      for (const p of PENDING_READY.get(db) ?? []) p.ready.add(db);
      PENDING_READY.delete(db);
      runTxHooks(frame.onCommit);
    } else if (stack.length > 0) {
      stack.at(-1)!.onCommit.push(...frame.onCommit);
      stack.at(-1)!.onRollback.push(...frame.onRollback);
    }
    return out;
  } catch (e) {
    const err = depth === 0 ? endFailedTransaction(db, e) : endFailedLevel(db, depth, name, e);
    TX_DEPTH.set(db, depth);
    settled = true;
    if (depth === 0) {
      DOOMED.delete(db);
      const all = stack.splice(0);
      TX_HOOKS.delete(db);
      for (let i = all.length - 1; i >= 0; i--) runTxHooks(all[i]!.onRollback, true);
    } else {
      stack.pop();
      runTxHooks(frame.onRollback, true);
    }
    throw err;
  } finally {
    if (!settled) {
      TX_DEPTH.set(db, depth);
      if (depth === 0) DOOMED.delete(db);
    }
  }
}

export class MoveSaveError extends Error {}
export const STORE_ACCESS_ERROR_BRAND = Symbol.for("stash.StoreAccessError");
export const storeAccessMessage = (status: 403 | 404): "forbidden" | "not found" => (status === 403 ? "forbidden" : "not found");
export class StoreAccessError extends Error {
  readonly [STORE_ACCESS_ERROR_BRAND] = true;
  override readonly name = "StoreAccessError";
  constructor(readonly status: 403 | 404) { super(storeAccessMessage(status)); }
}
export function isStoreAccessError(e: unknown): e is StoreAccessError {
  if (e instanceof StoreAccessError) return true;
  const c = e instanceof Error ? (e as Error & { status?: unknown; [STORE_ACCESS_ERROR_BRAND]?: unknown }) : null;
  return !!c && c[STORE_ACCESS_ERROR_BRAND] === true && (c.status === 403 || c.status === 404);
}

/** The item ids an item points at (provenance, kit members, recipe steps and ingredients, related tactics). */
export function itemRefs(item: StashItem): (string | undefined)[] {
  const refs = [item.provenance.derivedFrom?.itemId, ...(item.provenance.madeFrom?.map((r) => r.itemId) ?? []), ...(item.provenance.generation?.sourceItemIds ?? [])];
  if (item.kind === "design-kit") refs.push(...item.payload.members.map((m) => m.ref.itemId));
  if (item.kind === "recipe") refs.push(...item.payload.steps.flatMap((s) => s.refs.map((r) => r.itemId)), ...(item.payload.ingredients?.map((i) => i.ref?.itemId) ?? []));
  if (item.kind === "editing-tactic") refs.push(...item.payload.related.map((r) => r.itemId));
  return refs;
}

export interface IdentityStore { readonly db: DatabaseSync }

function requireMarkers(db: DatabaseSync): string {
  const marker = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!marker || ![TABLES_PHASE_VERSION, STORE_PHASE_VERSION].every((v) => db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(v)))
    throw new Error("unmigrated stash.db; apply tables and store migration phases before starting");
  return String(db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(STORE_PHASE_VERSION)!.receipt_digest);
}

export function openIdentityStore(path: string): IdentityStore {
  const memory = path === ":memory:";
  let fresh = true, layoutDigest: string = crypto.randomUUID(), freshCanvasPath: string | undefined;
  if (!memory) {
    assertOutsideDataHome(path, "user store");
    if (existsSync(path) && statSync(path).size > 0) {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        fresh = !reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
        if (!fresh) {
          layoutDigest = requireMarkers(reader);
          if (!reader.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION)) throw new Error("unmigrated stash.db; apply canvas migration phase");
          requireRunAuthorityShape(reader);
        }
      } finally { reader.close(); }
    }
    if (fresh) {
      const canvasPath = assertOutsideDataHome(path === defaultStorePath() ? (process.env.STASH_CANVAS_DB ?? join(dirname(path), "canvas.db")) : join(dirname(path), "canvas.db"), "canvas db");
      if (resolve(canvasPath) === resolve(path)) throw new Error("stash.db and canvas.db must be separate files");
      if (existsSync(canvasPath) && statSync(canvasPath).size > 0) throw new Error("existing canvas.db requires canvas migration");
      if (["-wal", "-shm", "-journal"].some((s) => existsSync(canvasPath + s))) throw new Error("canvas.db sidecar requires offline migration");
      freshCanvasPath = canvasPath;
    }
    requireMediaLayout(fresh, layoutDigest);
    if (freshCanvasPath) {
      mkdirSync(dirname(freshCanvasPath), { recursive: true });
      const canvas = new DatabaseSync(freshCanvasPath);
      try { canvas.exec(CANVAS_UPDATE_SCHEMA); } finally { canvas.close(); }
      chmodSync(freshCanvasPath, 0o600);
    }
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    if (fresh) runInTransaction(db, () => {
      db.exec(IDENTITY_SCHEMA + withMakeCanvasForeignKey(WORKSPACE_SCHEMA) + SYNC_GRANT_SCHEMA + MEDIA_SCHEMA);
      for (const v of [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, CANVAS_PHASE_VERSION])
        db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(v, nowIso(), v === STORE_PHASE_VERSION ? layoutDigest : "fresh", "");
      applyGenerationFollowSchema(db);
      applyGenerationApprovalSchema(db);
      applyItemInsightsSchema(db);
      applyAssistantLedgerSchema(db);
      applyInspirationSchema(db);
      applyRestyleSchema(db);
    });
    if (fresh && !memory) chmodSync(path, 0o600);
    requireMarkers(db);
    requireRunAuthorityShape(db);
    // Some insight objects without the rest (or without the receipt) would make smart boards look like ordinary,
    // writable boards: refuse before anything is served or the worker starts. "none" is a release before insights.
    if (itemInsightsState(db) === "partial") throw new Error("partially migrated stash.db (item insights); run tools/workspaces/migrate.mjs --apply before starting");
    for (const [table, actor] of Object.entries(TENANT_TABLES)) {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
      if (!["workspace_id", actor].every((name) => cols.some((c) => c.name === name && c.notnull === 1)))
        throw new Error("unmigrated or incomplete stash.db; run tools/workspaces/migrate.mjs --apply before starting");
    }
    // Both or neither: a disk that fills between them leaves the database as it was.
    db.exec(`BEGIN IMMEDIATE; ${ITEM_LOOKUP_INDEXES} COMMIT;`);
    db.exec("PRAGMA journal_mode=WAL;");
    return { db };
  } catch (error) { db.close(); throw error; }
}

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "board";
type Row = Record<string, unknown>;
const SETUP_RECEIPT_SCHEMA = `CREATE TEMP TABLE IF NOT EXISTS workspace_setup_receipts (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, request_id TEXT NOT NULL, input_digest TEXT NOT NULL, expires INTEGER NOT NULL, board_id TEXT NOT NULL, canvas_id TEXT NOT NULL, added INTEGER NOT NULL, existing INTEGER NOT NULL, PRIMARY KEY (workspace_id,request_id))`;

export class Store {
  readonly #db: DatabaseSync;
  readonly scope: StoreScope;
  private readonly onClose?: () => void;
  /** assertActive's query, prepared once: every read and write runs it first, so preparing it each time dominated large undos. */
  #activeCheck: StatementSync | null = null;

  constructor(scope: StoreScope, pathOrDb: string | DatabaseSync = defaultStorePath(), onClose?: () => void) {
    this.scope = Object.freeze(StoreScopeSchema.parse(scope));
    this.#db = typeof pathOrDb === "string" ? openIdentityStore(pathOrDb).db : pathOrDb;
    this.onClose = onClose;
    try {
      const digest = requireMarkers(this.#db);
      if (typeof pathOrDb !== "string" && this.#db.location() !== null) requireMediaLayout(false, digest);
      this.assertActive();
    } catch (error) { if (typeof pathOrDb === "string") this.#db.close(); throw error; }
  }
  // DDL run inside a transaction rolls back with it, so tables made there count as ready only until it ends, and for
  // good once it commits (markReady, runInTransaction).
  ensureAssistantTables(): void { runStatement(this.#db, () => { if (!isReady(this.#db, ASSISTANT_READY)) { this.assertActive(); this.#db.exec(ASSISTANT_SCHEMA); markReady(this.#db, ASSISTANT_READY); } }); }
  // ---- assistant ledger: additive, versioned tables; see assistant-ledger.ts ----
  /** Creates the ledger tables and their receipt on first use in an existing store; a fresh store has them already. */
  ensureAssistantLedger(): void {
    runStatement(this.#db, () => {
      if (isReady(this.#db, ASSISTANT_LEDGER_READY)) return;
      this.assertActive();
      if (!hasAssistantLedgerSchema(this.#db)) runInTransaction(this.#db, () => applyAssistantLedgerSchema(this.#db));
      markReady(this.#db, ASSISTANT_LEDGER_READY);
    });
  }
  // ---- end assistant ledger ----
  ensureAgentFirstTables(): void { runStatement(this.#db, () => { if (!isReady(this.#db, AGENT_FIRST_READY)) { this.assertActive(); ensureAgentFirstTables(this.#db); markReady(this.#db, AGENT_FIRST_READY); } }); }
  ensureMotionTables(): void { runStatement(this.#db, () => { if (!isReady(this.#db, MOTION_READY)) { this.assertActive(); ensureMotionTables(this.#db); markReady(this.#db, MOTION_READY); } }); }
  /** Whether a lazily made table exists, for a reader that must not make it. */
  hasTable(name: string): boolean { return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  /** Read-only access for derived insight projections (item_insights, item_field_marks): this scope must be active. */
  withInsights<T>(fn: (db: DatabaseSync) => T): T { this.assertActive(); return fn(this.#db); }
  /**
   * The owner's explicit clears (automatic values never refill them) and sets (a later clear is a new decision) on
   * one of this workspace's items. Not item data: kept out of change history and undo. Quiet before the insights
   * migration has run.
   */
  markItemFields(itemId: string, change: { cleared: string[]; set: string[] }): void {
    this.assertActive();
    if (!hasItemInsightsSchema(this.#db) || !this.getItem(itemId)) return;
    markFieldsCleared(this.#db, this.scope.workspaceId, itemId, change.cleared);
    unmarkFields(this.#db, this.scope.workspaceId, itemId, change.set);
  }
  /** Whether this store has the inspiration table; an older one needs `migrate.mjs --phase inspiration` first. */
  hasInspiration(): boolean { this.assertActive(); return hasInspirationSchema(this.#db); }
  /** Whether this store has the restyle table; an older one needs `migrate.mjs --phase restyle` first. */
  hasRestyle(): boolean { this.assertActive(); return hasRestyleSchema(this.#db); }
  hasGenerationApproval(): boolean { this.assertActive(); return hasGenerationApprovalSchema(this.#db); }
  close(): void { this.#db.close(); this.onClose?.(); }
  private assertActive(): void {
    this.#activeCheck ??= this.#db.prepare("SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.user_id=? AND m.status='active' AND u.status='active'");
    if (!this.#activeCheck.get(this.scope.workspaceId, this.scope.userId)) throw new StoreAccessError(403);
  }
  assertOwner(): void {
    this.assertActive();
    if (!this.prepare("SELECT 1 FROM workspace_members WHERE workspace_id=:workspace AND user_id=:actor AND role='owner' AND status='active'").get()) throw new StoreAccessError(403);
  }
  prepare(sql: string) {
    if (!sql.includes(":workspace")) throw new Error("scope placeholder missing");
    const statement = this.#db.prepare(sql), bindings: Record<string, SQLInputValue> = { ":workspace": this.scope.workspaceId };
    if (sql.includes(":actor")) bindings[":actor"] = this.scope.userId;
    return {
      get: (...args: SQLInputValue[]) => runStatement(this.#db, () => { this.assertActive(); return statement.get(bindings, ...args); }),
      all: (...args: SQLInputValue[]) => runStatement(this.#db, () => { this.assertActive(); return statement.all(bindings, ...args); }),
      run: (...args: SQLInputValue[]) => this.transaction(() => statement.run(bindings, ...args)),
    };
  }
  ownsWebRefSet(id: string): boolean { return !!this.prepare("SELECT 1 FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").get(id); }
  registerWebRefSet(id: string, createdAt: string): boolean {
    return this.transaction(() => {
      const row = this.prepare("SELECT user_id FROM web_ref_sets WHERE workspace_id=:workspace AND id=?").get(id);
      if (row) { if (row.user_id !== this.scope.userId) throw new StoreAccessError(404); return false; }
      this.prepare("INSERT INTO web_ref_sets VALUES (:workspace,:actor,?,?)").run(id, createdAt);
      return true;
    });
  }
  listWebRefSetIds(): string[] { return this.prepare("SELECT id FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor ORDER BY created_at DESC,id DESC").all().map((r) => String(r.id)); }
  deleteWebRefSet(id: string): void { this.prepare("DELETE FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").run(id); }
  /** One person's inspiration collections, newest change first, as stored JSON. */
  listInspiration(limit: number): string[] {
    return this.prepare("SELECT body FROM inspiration_collections WHERE workspace_id=:workspace AND user_id=:actor ORDER BY updated_at DESC,id DESC LIMIT ?").all(limit).map((r) => String(r.body));
  }
  readInspiration(id: string): string | null {
    const row = this.prepare("SELECT body FROM inspiration_collections WHERE workspace_id=:workspace AND user_id=:actor AND id=?").get(id);
    return row ? String(row.body) : null;
  }
  writeInspiration(row: { id: string; createdAt: string; updatedAt: string; body: string }): void {
    this.transaction(() => {
      const held = this.prepare("SELECT user_id FROM inspiration_collections WHERE workspace_id=:workspace AND id=?").get(row.id);
      if (held && held.user_id !== this.scope.userId) throw new StoreAccessError(404);
      this.prepare("INSERT INTO inspiration_collections VALUES (:workspace,:actor,?,?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET updated_at=excluded.updated_at, body=excluded.body").run(row.id, row.createdAt, row.updatedAt, row.body);
    });
  }
  /** Deletes this person's oldest collections beyond the newest `keep`; `justMade` always stays, whatever its time. */
  pruneInspiration(keep: number, justMade: string): void {
    this.prepare(`DELETE FROM inspiration_collections WHERE workspace_id=:workspace AND user_id=:actor AND id IN
      (SELECT id FROM inspiration_collections WHERE workspace_id=:workspace AND user_id=:actor AND id<>? ORDER BY updated_at DESC,id DESC LIMIT -1 OFFSET ?)`).run(justMade, Math.max(0, keep - 1));
  }
  deleteInspiration(id: string): boolean {
    return Number(this.prepare("DELETE FROM inspiration_collections WHERE workspace_id=:workspace AND user_id=:actor AND id=?").run(id).changes) > 0;
  }
  /** One person's restyle sets, newest change first, as stored JSON. A limit of -1 is all of them. */
  listRestyleSets(limit: number): string[] {
    return this.prepare("SELECT body FROM restyle_sets WHERE workspace_id=:workspace AND user_id=:actor ORDER BY updated_at DESC,id DESC LIMIT ?").all(limit).map((r) => String(r.body));
  }
  readRestyleSet(id: string): string | null {
    const row = this.prepare("SELECT body FROM restyle_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").get(id);
    return row ? String(row.body) : null;
  }
  writeRestyleSet(row: { id: string; createdAt: string; updatedAt: string; body: string }): void {
    this.transaction(() => {
      const held = this.prepare("SELECT user_id FROM restyle_sets WHERE workspace_id=:workspace AND id=?").get(row.id);
      if (held && held.user_id !== this.scope.userId) throw new StoreAccessError(404);
      this.prepare("INSERT INTO restyle_sets VALUES (:workspace,:actor,?,?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET updated_at=excluded.updated_at, body=excluded.body").run(row.id, row.createdAt, row.updatedAt, row.body);
    });
  }
  updateRestyleSet(
    id: string,
    fn: (body: string) => { updatedAt: string; body: string },
  ): string | null {
    return this.transaction(() => {
      const row = this.prepare(
        "SELECT body FROM restyle_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?",
      ).get(id);
      if (!row) return null;
      const next = fn(String(row.body));
      this.prepare(
        "UPDATE restyle_sets SET updated_at=?, body=? WHERE workspace_id=:workspace AND user_id=:actor AND id=?",
      ).run(next.updatedAt, next.body, id);
      return next.body;
    });
  }
  deleteRestyleSet(id: string): boolean {
    return Number(this.prepare("DELETE FROM restyle_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").run(id).changes) > 0;
  }
  instanceCapAllows(day: string, credits: number, cap: number): boolean {
    this.assertActive();
    return Number(this.#db.prepare("SELECT COALESCE(SUM(credits),0) AS n FROM generation_spend WHERE day=?").get(day)!.n) + credits <= cap;
  }
  private assertRef(table: "items" | "boards", id: string, inLib: () => unknown, label: string): void {
    this.assertActive();
    if (this.prepare(`SELECT 1 FROM ${table} WHERE workspace_id=:workspace AND id=?`).get(id)) return;
    if (strictWorkspace()) { if (!inLib()) throw new StoreAccessError(404); return; }
    if (this.#db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND workspace_id<>? LIMIT 1`).get(id, this.scope.workspaceId) && !inLib()) throw new Error(`${label} not in workspace`);
  }
  assertItemReference(id: string): void { this.assertRef("items", id, () => getLibrary().summary(id), "item"); }
  assertBoardReference(id: string): void { if (id !== MADE_BOARD_ID) this.assertRef("boards", id, () => getLibrary().board(id), "board"); else this.assertActive(); }
  private requireCanvasPhase(): void { if (!this.#db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION)) throw new Error("unmigrated stash.db; apply canvas migration phase"); }
  assertCanvasReference(id: string): void {
    this.requireCanvasPhase(); this.assertActive();
    if (!this.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").get(id)) throw new StoreAccessError(404);
  }
  registerCanvas(id: string, title: string): void {
    this.requireCanvasPhase();
    this.transaction(() => { this.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES (:workspace,?,?,:actor,?) ON CONFLICT DO NOTHING").run(id, title, nowIso()); this.assertCanvasReference(id); });
  }
  prepareSetupReceipts(now: number): void {
    runStatement(this.#db, () => { this.assertActive(); this.#db.exec(SETUP_RECEIPT_SCHEMA); this.#db.prepare("DELETE FROM temp.workspace_setup_receipts WHERE expires <= ?").run(now); });
  }
  listCanvases() { this.requireCanvasPhase(); return this.prepare("SELECT id,title FROM canvases WHERE workspace_id=:workspace AND deleted_at IS NULL ORDER BY id").all(); }
  private canvasSummaryRows(where: string, order: string): Row[] {
    this.requireCanvasPhase();
    return this.prepare(`SELECT c.id,c.title,c.created_at,c.deleted_at,(SELECT COUNT(*) FROM makes m WHERE m.workspace_id=c.workspace_id AND m.canvas_id=c.id) AS makes FROM canvases c WHERE c.workspace_id=:workspace AND ${where} ORDER BY ${order}`).all() as Row[];
  }
  listCanvasSummaries(): { id: string; title: string; createdAt: string; makes: number }[] {
    return this.canvasSummaryRows("c.deleted_at IS NULL", "c.created_at DESC,c.id")
      .map((r) => ({ id: String(r.id), title: String(r.title), createdAt: String(r.created_at), makes: Number(r.makes) }));
  }
  /** Every soft-deleted canvas of this workspace, last deleted first. Owner only like deleteCanvas: only who may delete may see or restore them. */
  listDeletedCanvases(): { id: string; title: string; createdAt: string; makes: number; deletedAt: string }[] {
    this.requireCanvasPhase();
    if (strictWorkspace()) this.assertOwner();
    return this.canvasSummaryRows("c.deleted_at IS NOT NULL", "c.deleted_at DESC,c.id")
      .map((r) => ({ id: String(r.id), title: String(r.title), createdAt: String(r.created_at), makes: Number(r.makes), deletedAt: String(r.deleted_at) }));
  }
  deleteCanvas(id: string): boolean {
    this.requireCanvasPhase();
    if (strictWorkspace()) this.assertOwner();
    return Number(this.prepare("UPDATE canvases SET deleted_at=? WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").run(nowIso(), id).changes) > 0;
  }
  /**
   * Puts a soft-deleted canvas back under its own id, owner only like deleteCanvas. Its document and makes never left
   * disk, so its content comes back exactly. Sync grants and agent runs the delete ended stay ended. False (nothing
   * written) unless the canvas is soft-deleted in this workspace. Each restore is counted (canvas_restores), so a later
   * deletion is never taken for the one before it, even with the same deleted_at stamp.
   */
  restoreCanvas(id: string): boolean {
    this.requireCanvasPhase();
    if (strictWorkspace()) this.assertOwner();
    this.ensureAgentFirstTables();
    return this.transaction(() => {
      if (!(Number(this.prepare("UPDATE canvases SET deleted_at=NULL WHERE workspace_id=:workspace AND id=? AND deleted_at IS NOT NULL").run(id).changes) > 0)) return false;
      this.prepare("INSERT INTO canvas_restores (workspace_id, canvas_id, n) VALUES (:workspace, ?, 1) ON CONFLICT(workspace_id, canvas_id) DO UPDATE SET n = n + 1").run(id);
      return true;
    });
  }
  /**
   * A person's own restore: restoreCanvas, and it closes the trash entries that agent deletions left for the canvas.
   * With one still open, undoing that run later would bring the canvas back after the person deleted it again.
   */
  restoreCanvasByPerson(id: string): boolean {
    return this.transaction(() => {
      if (!this.restoreCanvas(id)) return false;
      this.prepare("UPDATE trash_entries SET restored_at=? WHERE workspace_id=:workspace AND entity_type='canvas' AND entity_id=? AND restored_at IS NULL").run(nowIso(), id);
      return true;
    });
  }
  renameCanvas(canvasId: string, title: string): boolean {
    this.requireCanvasPhase();
    const clean = title.trim();
    if (!clean || clean.length > 200) throw new Error("canvas title must be between 1 and 200 characters");
    return Number(this.prepare("UPDATE canvases SET title=? WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").run(clean, canvasId).changes) > 0;
  }
  saveBoardPairs(): { item_id: string; board_id: string }[] { return this.prepare("SELECT DISTINCT item_id, board_id FROM saves WHERE workspace_id=:workspace").all() as { item_id: string; board_id: string }[]; }
  boardsOfItem(itemId: string): string[] { return this.prepare("SELECT DISTINCT board_id FROM saves WHERE workspace_id=:workspace AND item_id=?").all(itemId).map((r) => String(r.board_id)); }
  private toBoard(r: Row): Board {
    const n = (this.prepare("SELECT count(*) AS n FROM saves WHERE workspace_id = :workspace AND board_id = ?").get(r.id as string) as { n: number }).n;
    return { id: r.id as string, slug: r.slug as string, title: r.title as string, description: (r.description as string | null) ?? null, cover: (r.cover as string | null) ?? null, origin: "user", parentId: (r.parent_id as string | null) ?? null, isPrivate: r.is_private === 1, itemCount: Number(n), createdAt: r.created_at as string, updatedAt: r.updated_at as string };
  }
  listBoards(): Board[] { this.ensureAgentFirstTables(); return (this.prepare("SELECT * FROM boards WHERE workspace_id = :workspace ORDER BY ord ASC, created_at ASC").all() as Row[]).map((r) => this.toBoard(r)); }
  getBoard(id: string): Board | null { const r = this.prepare("SELECT * FROM boards WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined; return r ? this.toBoard(r) : null; }
  createBoard(input: { id?: string; title: string; description?: string | null; parentId?: string | null; isPrivate?: boolean; cover?: string | null; ord?: number }): Board {
    this.ensureAgentFirstTables();
    if (input.parentId && !this.getBoard(input.parentId)) throw new StoreAccessError(404);
    const id = input.id && !this.getBoard(input.id) ? input.id : uid("b"), now = freshBoardCreatedAt(this.#db, this.scope.workspaceId, id, nowIso());
    const nextOrd = input.ord !== undefined && Number.isInteger(input.ord) && input.ord >= 0
      ? input.ord
      : Number((this.prepare("SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM boards WHERE workspace_id = :workspace").get() as { next_ord: number }).next_ord);
    this.prepare("INSERT INTO boards (workspace_id, created_by, id, slug, title, description, cover, parent_id, is_private, created_at, updated_at, ord) VALUES (:workspace, :actor, ?,?,?,?,?,?,?,?,?,?)")
      .run(id, `${slugify(input.title)}-${id.slice(2, 8)}`, input.title, input.description ?? null, input.cover ?? null, input.parentId ?? null, input.isPrivate ? 1 : 0, now, now, nextOrd);
    return this.getBoard(id)!;
  }
  transaction<T>(fn: () => T): T { return runInTransaction(this.#db, () => { this.assertActive(); return fn(); }); }
  onCommit(fn: () => void): void { onTransactionCommit(this.#db, fn); }
  onRollback(fn: () => void): void { onTransactionRollback(this.#db, fn); }
  /** True while this store's connection has an open transaction, whoever opened it. */
  get inTransaction(): boolean { return this.#db.isTransaction; }
  addSaves(boardId: string, itemIds: string[], part: string | null = null, idOf: (itemId: string) => string = () => uid("s")): Save[] {
    const normPart = part === "" ? null : part;
    this.transaction(() => {
      for (const id of itemIds) this.assertItemReference(id);
      if (!this.getBoard(boardId)) throw new Error(`unknown user board ${boardId}`);
      assertNotSmart(this.#db, this.scope.workspaceId, boardId, "save");
      this.ensureAgentFirstTables(); // row triggers: each new save is its own row instance (row-instances.ts)
      let prev = (this.prepare("SELECT ord FROM saves WHERE workspace_id = :workspace AND board_id = ? ORDER BY ord DESC LIMIT 1").get(boardId) as { ord: string } | undefined)?.ord ?? null;
      const now = nowIso(), insert = this.prepare("INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, :actor, ?,?,?,?,?,NULL,?) ON CONFLICT DO NOTHING");
      for (const itemId of itemIds) { const ord = generateKeyBetween(prev, null), id = idOf(itemId); if (Number(insert.run(id, boardId, itemId, normPart, ord, now).changes) > 0) prev = ord; }
      this.prepare("UPDATE boards SET updated_at = ? WHERE workspace_id = :workspace AND id = ?").run(now, boardId);
    });
    return this.listSaves(boardId).filter((s) => itemIds.includes(s.itemId) && s.part === normPart);
  }
  updateBoard(id: string, patch: { title?: string; description?: string | null; isPrivate?: boolean; cover?: string | null; parentId?: string | null; ord?: number }): Board | null {
    this.ensureAgentFirstTables();
    return this.transaction(() => {
      const row = this.prepare("SELECT * FROM boards WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined;
      if (!row) return null;
      const b = this.toBoard(row);
      if (patch.cover) this.assertItemReference(patch.cover);
      let nextParentId = b.parentId;
      if (patch.parentId !== undefined) {
        if (patch.parentId === null) {
          nextParentId = null;
        } else {
          if (patch.parentId === id) throw new Error("a board cannot be its own parent");
          const visited = new Set<string>([id]);
          let cursor: string | null = patch.parentId;
          while (cursor !== null) {
            if (visited.has(cursor)) throw new Error("board reparenting would create a cycle");
            visited.add(cursor);
            const ancestor = this.prepare("SELECT parent_id FROM boards WHERE workspace_id = :workspace AND id = ?").get(cursor) as { parent_id: string | null } | undefined;
            if (!ancestor) throw new StoreAccessError(404);
            cursor = ancestor.parent_id;
          }
          nextParentId = patch.parentId;
        }
      }
      const curOrd = Number(row.ord ?? 0);
      if (patch.ord !== undefined && (!Number.isInteger(patch.ord) || patch.ord < 0)) throw new Error("ord must be a non-negative integer");
      const nextOrd = patch.ord ?? curOrd;
      this.prepare("UPDATE boards SET title = ?, description = ?, is_private = ?, cover = ?, parent_id = ?, ord = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?")
        .run(patch.title ?? b.title, patch.description === undefined ? b.description : patch.description, (patch.isPrivate ?? b.isPrivate) ? 1 : 0, patch.cover === undefined ? b.cover : patch.cover, nextParentId, nextOrd, nowIso(), id);
      return this.getBoard(id);
    });
  }
  reorderBoards(ids: readonly string[], parentId?: string | null): Board[] {
    this.ensureAgentFirstTables();
    if (new Set(ids).size !== ids.length) throw new Error("board ids must be unique");
    return this.transaction(() => {
      if (parentId !== undefined && parentId !== null) {
        if (ids.includes(parentId)) throw new Error("board cannot be its own parent");
        if (!this.prepare("SELECT 1 FROM boards WHERE workspace_id = :workspace AND id = ?").get(parentId)) throw new StoreAccessError(404);
      }
      for (const id of ids) {
        if (!this.prepare("SELECT 1 FROM boards WHERE workspace_id = :workspace AND id = ?").get(id)) throw new StoreAccessError(404);
        if (parentId !== undefined && parentId !== null) {
          const visited = new Set<string>([id]);
          let cursor: string | null = parentId;
          while (cursor) {
            if (visited.has(cursor)) throw new Error("board parent cycle detected");
            visited.add(cursor);
            const ancestor = this.prepare("SELECT parent_id FROM boards WHERE workspace_id = :workspace AND id = ?").get(cursor) as { parent_id: string | null } | undefined;
            if (!ancestor) throw new StoreAccessError(404);
            cursor = ancestor.parent_id;
          }
        }
      }
      const now = nowIso();
      if (parentId !== undefined) {
        const stmt = this.prepare("UPDATE boards SET ord = ?, parent_id = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?");
        ids.forEach((id, idx) => stmt.run(idx, parentId, now, id));
      } else {
        const stmt = this.prepare("UPDATE boards SET ord = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?");
        ids.forEach((id, idx) => stmt.run(idx, now, id));
      }
      return this.listBoards();
    });
  }
  deleteBoard(id: string): boolean {
    if (strictWorkspace()) this.assertOwner();
    return Number(this.prepare("DELETE FROM boards WHERE workspace_id = :workspace AND id = ?").run(id).changes) > 0;
  }
  removeSaves(saveIds: string[]): number {
    return this.transaction(() => {
      if (strictWorkspace()) {
        const rows = saveIds.map((id) => this.prepare("SELECT created_by FROM saves WHERE workspace_id=:workspace AND id=?").get(id));
        if (rows.some((r) => r && r.created_by !== this.scope.userId)) throw new StoreAccessError(403);
        if (rows.some((r) => !r)) throw new StoreAccessError(404);
      }
      const del = this.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?");
      return saveIds.reduce((n, id) => n + Number(del.run(id).changes), 0);
    });
  }
  moveSave(saveId: string, before: string | null, after: string | null): string {
    return this.transaction(() => {
      const save = this.getSave(saveId);
      if (!save) throw new MoveSaveError(`unknown save ${saveId}`);
      assertNotSmart(this.#db, this.scope.workspaceId, save.boardId, "reorder");
      let rest = this.listSaves(save.boardId).filter((s) => s.id !== saveId);
      const at = neighborIndex(rest.map((s) => s.id), saveId, before, after, {
        allowBothNull: false, selfMsg: "a save cannot be its own neighbour", missingMsg: (id) => `neighbour ${id} is not on the same board`,
        notAdjMsg: "before and after are not adjacent", emptyMsg: "give before or after: the board has other saves",
      }, (m) => new MoveSaveError(m));
      // Each save this re-keys gets a new order change (row triggers, row-instances.ts): a rebalance moves them all.
      this.ensureAgentFirstTables();
      const set = this.prepare("UPDATE saves SET ord = ? WHERE workspace_id = :workspace AND id = ?");
      if (rest.some((s, i) => i > 0 && rest[i - 1]!.order >= s.order)) {
        const keys = generateNKeysBetween(null, null, rest.length);
        rest = rest.map((s, i) => { set.run(keys[i]!, s.id); return { ...s, order: keys[i]! }; });
      }
      const ord = generateKeyBetween(rest[at - 1]?.order ?? null, rest[at]?.order ?? null);
      set.run(ord, saveId);
      return ord;
    });
  }
  private toSave = (r: Row): Save => ({ id: r.id as string, boardId: r.board_id as string, itemId: r.item_id as string, part: (r.part as string | null) || null, order: r.ord as string, note: (r.note as string | null) ?? null, savedAt: r.saved_at as string });
  savedBoardsOf(itemIds: readonly string[]): { itemId: string; boardIds: string[] }[] {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return [];
    if (ids.length > SAVED_ITEMS_MAX) throw new Error(`at most ${SAVED_ITEMS_MAX} item ids`);
    const rows = this.prepare(`SELECT item_id, board_id FROM saves WHERE workspace_id = :workspace AND (part IS NULL OR part = '') AND item_id IN (${ids.map(() => "?").join(",")}) ORDER BY item_id, board_id`).all(...ids) as { item_id: string; board_id: string }[];
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.item_id, [...(out.get(r.item_id) ?? []), r.board_id]);
    return [...out].map(([itemId, boardIds]) => ({ itemId, boardIds }));
  }
  listSaves(boardId: string): Save[] { return (this.prepare("SELECT * FROM saves WHERE workspace_id = :workspace AND board_id = ? ORDER BY ord").all(boardId) as Row[]).map(this.toSave); }
  /** The saves on a board that the person in scope made. Other members' saves are left out. */
  listOwnSaves(boardId: string): Save[] { return (this.prepare("SELECT * FROM saves WHERE workspace_id = :workspace AND created_by = :actor AND board_id = ? ORDER BY ord").all(boardId) as Row[]).map(this.toSave); }
  getSave(id: string): Save | null { const r = this.prepare("SELECT * FROM saves WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined; return r ? this.toSave(r) : null; }
  putItem(item: StashItem): StashItem {
    const parsed = StashItemSchema.parse(item);
    this.ensureAgentFirstTables(); // row triggers: each new item is its own row instance (row-instances.ts)
    this.transaction(() => {
      const prev = this.getItem(parsed.id), held = new Set(prev ? itemRefs(prev) : []), now = nowIso();
      for (const ref of new Set(itemRefs(parsed))) if (ref && !held.has(ref)) this.assertItemReference(ref);
      for (const boardId of parsed.boards) this.assertBoardReference(boardId);
      // An edit made from an earlier read does not take a picture saved since then out of the library again (drafts.ts).
      if (prev && !prev.provenance.generation?.draft) delete parsed.provenance.generation?.draft;
      this.prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,?,?) ON CONFLICT(workspace_id, id) DO UPDATE SET kind=excluded.kind, json=excluded.json, updated_at=excluded.updated_at")
        .run(parsed.id, parsed.kind, JSON.stringify(parsed), parsed.createdAt ?? now, now);
    });
    return parsed;
  }
  getItem(id: string): StashItem | null { const r = this.prepare("SELECT json FROM items WHERE workspace_id = :workspace AND id = ?").get(id) as { json: string } | undefined; return r ? StashItemSchema.parse(JSON.parse(r.json)) : null; }
  listMembershipsOfItem(id: string): Membership[] {
    return (this.prepare("SELECT kit_id, item_id, part, role, ord FROM memberships WHERE workspace_id = :workspace AND (item_id = ? OR kit_id = ?) ORDER BY ord ASC").all(id, id) as Row[])
      .map((r) => ({ kitId: String(r.kit_id), itemId: String(r.item_id), part: (r.part as string | null) ?? null, role: String(r.role) as Membership["role"], order: String(r.ord) }));
  }
  deleteItem(id: string): { removedSaves: number } | null {
    if (strictWorkspace()) this.assertOwner();
    if (!this.prepare("SELECT 1 FROM items WHERE workspace_id = :workspace AND id = ?").get(id)) return null;
    this.ensureAgentFirstTables();
    return this.transaction(() => {
      const removedSaves = Number(this.prepare("DELETE FROM saves WHERE workspace_id = :workspace AND item_id = ?").run(id).changes);
      this.prepare("DELETE FROM memberships WHERE workspace_id = :workspace AND (item_id = ? OR kit_id = ?)").run(id, id);
      this.prepare("DELETE FROM canvas_picks WHERE workspace_id = :workspace AND item_id = ?").run(id);
      this.prepare("DELETE FROM items WHERE workspace_id = :workspace AND id = ?").run(id);
      this.prepare("UPDATE boards SET cover = NULL WHERE workspace_id = :workspace AND cover = ?").run(id);
      return { removedSaves };
    });
  }
  /** The library's own items, newest first, without drafts (drafts.ts). */
  listItems(): StashItem[] { return (this.prepare(`SELECT json FROM items i WHERE workspace_id = :workspace AND ${DRAFT_SQL} IS NOT TRUE ORDER BY created_at DESC`).all() as { json: string }[]).map((r) => StashItemSchema.parse(JSON.parse(r.json))); }
  addMembership(m: Omit<Membership, "order">): Membership {
    return this.transaction(() => {
      this.assertItemReference(m.kitId); this.assertItemReference(m.itemId);
      const last = this.prepare("SELECT ord FROM memberships WHERE workspace_id = :workspace AND kit_id = ? ORDER BY ord DESC LIMIT 1").get(m.kitId) as { ord: string } | undefined;
      const order = generateKeyBetween(last?.ord ?? null, null);
      // A member added is a new row instance (row triggers, row-instances.ts); one held already keeps its own.
      this.ensureAgentFirstTables();
      const row = this.prepare("INSERT INTO memberships (workspace_id, created_by, kit_id, item_id, part, role, ord) VALUES (:workspace, :actor, ?,?,?,?,?) ON CONFLICT DO UPDATE SET role = excluded.role RETURNING ord").get(m.kitId, m.itemId, m.part, m.role, order) as { ord: string } | undefined;
      return { ...m, order: row ? String(row.ord) : order };
    });
  }
  listMemberships(kitId: string): Membership[] {
    return (this.prepare("SELECT * FROM memberships WHERE workspace_id = :workspace AND kit_id = ? ORDER BY ord").all(kitId) as Row[]).map((r) => ({
      kitId: r.kit_id as string, itemId: r.item_id as string, part: (r.part as string | null) ?? null, role: r.role as string, order: r.ord as string,
    }));
  }
}

const SHARED = Symbol.for("stash.data.store");
type DatabaseEntry = { identity: IdentityStore; scopes: Map<string, Store> };
const sharedStores = (): Map<string, DatabaseEntry> => ((globalThis as typeof globalThis & { [SHARED]?: Map<string, DatabaseEntry> })[SHARED] ??= new Map());
function databaseEntry(path: string): DatabaseEntry {
  const stores = sharedStores();
  return stores.get(path) ?? (stores.set(path, { identity: openIdentityStore(path), scopes: new Map() }), stores.get(path)!);
}
export const getIdentityStore = (): IdentityStore => databaseEntry(defaultStorePath()).identity;
export function getStore(scope: StoreScope): Store {
  const path = defaultStorePath(), entry = databaseEntry(path), key = JSON.stringify([scope.workspaceId, scope.userId]);
  return entry.scopes.get(key) ?? (entry.scopes.set(key, new Store(scope, entry.identity.db, () => sharedStores().delete(path))), entry.scopes.get(key)!);
}
