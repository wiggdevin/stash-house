/**
 * User store: boards, saves, user-made items and kit memberships in SQLite (node:sqlite, no native build).
 * Library data is never written here or anywhere else.
 */
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  SAVED_ITEMS_MAX,
  MADE_BOARD_ID,
  StashItemSchema,
  type Board,
  type Membership,
  type Save,
  type StashItem,
  type StoreScope,
  StoreScopeSchema,
} from "@stash/schema";
import { assertOutsideDataHome, defaultStorePath, requireMediaLayout } from "./config";
import { IDENTITY_SCHEMA } from "./auth-schema";
import { getLibrary } from "./library";
import { CANVAS_PHASE_VERSION, CANVAS_UPDATE_SCHEMA, SYNC_GRANT_SCHEMA, requireRunAuthorityShape, withMakeCanvasForeignKey } from "./canvas-schema";
import { WORKSPACE_SCHEMA, MEDIA_SCHEMA, STORE_PHASE_VERSION, TABLES_PHASE_VERSION, TENANT_TABLES } from "./workspace-schema";

import { applyGenerationFollowSchema } from "./generation-follow";
import { applyGenerationApprovalSchema, hasGenerationApprovalSchema } from "./generation-approval";
import { ASSISTANT_SCHEMA } from "./assistant";

/** Databases whose additive assistant tables (Spec 3A) exist; checked once per connection. */
const ASSISTANT_READY = new WeakSet<DatabaseSync>();

const TX_DEPTH = new WeakMap<DatabaseSync, number>();

/**
 * Runs `fn` in one write transaction on `db` (BEGIN IMMEDIATE). Calls nest: an inner call uses a SAVEPOINT, so it
 * rolls back alone when it throws and the outer transaction decides whether the whole thing commits. `fn` must be
 * synchronous: an await inside would let other requests of this process write inside the open transaction.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = TX_DEPTH.get(db) ?? 0;
  const name = `stash_sp_${depth}`;
  db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
  TX_DEPTH.set(db, depth + 1);
  try {
    const out = fn();
    if (out instanceof Promise) throw new Error("transaction callbacks must be synchronous");
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
    return out;
  } catch (e) {
    if (depth === 0) db.exec("ROLLBACK");
    else db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    throw e;
  } finally {
    TX_DEPTH.set(db, depth);
  }
}

/** A move with neighbours that do not fit the board (PATCH /api/saves/:id answers 400). */
export class MoveSaveError extends Error {}

export const STORE_ACCESS_ERROR_BRAND = Symbol.for("stash.StoreAccessError");

export function storeAccessMessage(status: 403 | 404): "forbidden" | "not found" {
  return status === 403 ? "forbidden" : "not found";
}

export class StoreAccessError extends Error {
  readonly [STORE_ACCESS_ERROR_BRAND] = true;
  override readonly name = "StoreAccessError";
  constructor(readonly status: 403 | 404) { super(storeAccessMessage(status)); }
}

export function isStoreAccessError(e: unknown): e is StoreAccessError {
  if (e instanceof StoreAccessError) return true;
  if (!(e instanceof Error)) return false;
  const candidate = e as Error & { status?: unknown; [STORE_ACCESS_ERROR_BRAND]?: unknown };
  return candidate[STORE_ACCESS_ERROR_BRAND] === true && (candidate.status === 403 || candidate.status === 404);
}
const strictWorkspace = () => process.env.STASH_AUTH_MODE === "google";

/** Item ids an item points at (provenance, kit members, recipe and tactic refs); may hold undefined and repeats. */
function itemRefs(item: StashItem): (string | undefined)[] {
  const refs = [item.provenance.derivedFrom?.itemId,
    ...item.provenance.madeFrom?.map(ref => ref.itemId) ?? [],
    ...item.provenance.generation?.sourceItemIds ?? []];
  if (item.kind === "design-kit") refs.push(...item.payload.members.map(m=>m.ref.itemId));
  if (item.kind === "recipe") refs.push(...item.payload.steps.flatMap(step=>step.refs.map(ref=>ref.itemId)), ...item.payload.ingredients?.map(i=>i.ref?.itemId) ?? []);
  if (item.kind === "editing-tactic") refs.push(...item.payload.related.map(ref=>ref.itemId));
  return refs;
}


// The old layer names remain idempotent schema aliases for callers that explicitly initialize schema.
export const AGENT_LAYER_SCHEMA = WORKSPACE_SCHEMA;
export const MAKER_LAYER_SCHEMA = WORKSPACE_SCHEMA;
export const CREDENTIALS_SCHEMA = WORKSPACE_SCHEMA;

export interface IdentityStore { readonly db: DatabaseSync }

/** Raw identity/database initialization only. Content repositories always use a scoped Store. */
function requireMarkers(db: DatabaseSync): string {
  const marker = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!marker || ![TABLES_PHASE_VERSION, STORE_PHASE_VERSION].every(version =>
    db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(version))) {
    throw new Error("unmigrated stash.db; apply tables and store migration phases before starting");
  }
  return String(db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(STORE_PHASE_VERSION)!.receipt_digest);
}

export function openIdentityStore(path: string): IdentityStore {
  const memory = path === ":memory:";
  let fresh = true, layoutDigest:string=crypto.randomUUID();
  if (!memory) {
    assertOutsideDataHome(path, "user store");
    if (existsSync(path) && statSync(path).size > 0) {
      const reader = new DatabaseSync(path,{readOnly:true});
      try {
        fresh = !reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
        if (!fresh) {
          layoutDigest=requireMarkers(reader);
          if (!reader.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION))
            throw new Error("unmigrated stash.db; apply canvas migration phase");
          requireRunAuthorityShape(reader);
        }
      } finally { reader.close(); }
    }
    let freshCanvasPath:string|undefined;
    if (fresh) {
      const canvasPath = assertOutsideDataHome(path === defaultStorePath() ? (process.env.STASH_CANVAS_DB ?? join(dirname(path),"canvas.db")) : join(dirname(path),"canvas.db"), "canvas db");
      if(resolve(canvasPath)===resolve(path))throw new Error("stash.db and canvas.db must be separate files");
      if (existsSync(canvasPath) && statSync(canvasPath).size > 0) throw new Error("existing canvas.db requires canvas migration");
      if (["-wal","-shm","-journal"].some(s=>existsSync(canvasPath+s))) throw new Error("canvas.db sidecar requires offline migration");
      freshCanvasPath=canvasPath;
    }
    requireMediaLayout(fresh,layoutDigest);
    if(freshCanvasPath){
      mkdirSync(dirname(freshCanvasPath),{recursive:true});
      // Publish the empty canvas schema before the stash marker, just as the migration publishes canvas first.
      const canvas = new DatabaseSync(freshCanvasPath);
      try { canvas.exec(CANVAS_UPDATE_SCHEMA); } finally { canvas.close(); }
      chmodSync(freshCanvasPath,0o600);
    }
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    if (fresh) runInTransaction(db, () => {
      db.exec(IDENTITY_SCHEMA);
      db.exec(withMakeCanvasForeignKey(WORKSPACE_SCHEMA));
      db.exec(SYNC_GRANT_SCHEMA);
      db.exec(MEDIA_SCHEMA);
      for (const version of [TABLES_PHASE_VERSION,STORE_PHASE_VERSION,CANVAS_PHASE_VERSION])
        db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(version,new Date().toISOString(),version===STORE_PHASE_VERSION?layoutDigest:"fresh","");
      applyGenerationFollowSchema(db);
      applyGenerationApprovalSchema(db);
    });
    if(fresh&&!memory)chmodSync(path,0o600);
    requireMarkers(db);
    requireRunAuthorityShape(db);
    for (const [table,actor] of Object.entries(TENANT_TABLES)) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
      if (!["workspace_id",actor].every(name=>columns.some(c=>c.name===name && c.notnull===1))) {
        throw new Error("unmigrated or incomplete stash.db; run tools/workspaces/migrate.mjs --apply before starting");
      }
    }
    db.exec("PRAGMA journal_mode=WAL;");
    return { db };
  } catch (error) { db.close(); throw error; }
}
const uid = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "board";

type Row = Record<string, unknown>;

const SETUP_RECEIPT_SCHEMA = `CREATE TEMP TABLE IF NOT EXISTS workspace_setup_receipts (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, request_id TEXT NOT NULL, input_digest TEXT NOT NULL,
  expires INTEGER NOT NULL, board_id TEXT NOT NULL, canvas_id TEXT NOT NULL, added INTEGER NOT NULL, existing INTEGER NOT NULL,
  PRIMARY KEY (workspace_id,request_id)
)`;

export class Store {
  readonly #db: DatabaseSync;

  readonly scope: StoreScope;
  private readonly onClose?: () => void;

  constructor(scope: StoreScope, pathOrDb: string | DatabaseSync = defaultStorePath(), onClose?: () => void) {
    this.scope = Object.freeze(StoreScopeSchema.parse(scope));
    this.#db = typeof pathOrDb === "string" ? openIdentityStore(pathOrDb).db : pathOrDb;
    this.onClose = onClose;
    try {
      const digest=requireMarkers(this.#db);
      if (typeof pathOrDb !== "string" && this.#db.location() !== null) requireMediaLayout(false,digest);
      this.assertActive();
    } catch (error) {
      if (typeof pathOrDb === "string") this.#db.close();
      throw error;
    }
  }

  /** Create the additive assistant tables (assistant.ts) when missing. Idempotent; safe on fresh and older databases. */
  ensureAssistantTables(): void {
    if (ASSISTANT_READY.has(this.#db)) return;
    this.assertActive();
    this.#db.exec(ASSISTANT_SCHEMA);
    ASSISTANT_READY.add(this.#db);
  }

  hasGenerationApproval(): boolean {
    this.assertActive();
    return hasGenerationApprovalSchema(this.#db);
  }

  close(): void {
    this.#db.close();
    this.onClose?.();
  }

  private assertActive(): void {
    if (!this.#db.prepare(`SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=? AND m.user_id=? AND m.status='active' AND u.status='active'`)
      .get(this.scope.workspaceId,this.scope.userId)) throw new StoreAccessError(403);
  }

  assertOwner(): void {
    this.assertActive();
    if (!this.prepare("SELECT 1 FROM workspace_members WHERE workspace_id=:workspace AND user_id=:actor AND role='owner' AND status='active'").get()) {
      throw new StoreAccessError(403);
    }
  }

  /** Each SQL statement supplies its own explicit workspace predicate/column. Named scope values cannot be overridden. */
  prepare(sql: string) {
    if (!sql.includes(":workspace")) throw new Error("scope placeholder missing");
    const statement = this.#db.prepare(sql);
    const bindings: Record<string, SQLInputValue> = { ":workspace": this.scope.workspaceId };
    if (sql.includes(":actor")) bindings[":actor"] = this.scope.userId;
    return {
      get: (...args: SQLInputValue[]) => { this.assertActive(); return statement.get(bindings,...args); },
      all: (...args: SQLInputValue[]) => { this.assertActive(); return statement.all(bindings,...args); },
      run: (...args: SQLInputValue[]) => this.transaction(() => statement.run(bindings,...args)),
    };
  }

  ownsWebRefSet(id:string):boolean {
    return !!this.prepare("SELECT 1 FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").get(id);
  }

  /** Returns true when a new registry row was inserted. A foreign set is indistinguishable from missing. */
  registerWebRefSet(id:string,createdAt:string):boolean {
    return this.transaction(()=>{
      const row=this.prepare("SELECT user_id FROM web_ref_sets WHERE workspace_id=:workspace AND id=?").get(id);
      if(row) {
        if(row.user_id!==this.scope.userId) throw new StoreAccessError(404);
        return false;
      }
      this.prepare("INSERT INTO web_ref_sets VALUES (:workspace,:actor,?,?)").run(id,createdAt);
      return true;
    });
  }
  listWebRefSetIds():string[] {
    return this.prepare("SELECT id FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor ORDER BY created_at DESC,id DESC").all().map(r=>String(r.id));
  }
  deleteWebRefSet(id:string):void {
    this.prepare("DELETE FROM web_ref_sets WHERE workspace_id=:workspace AND user_id=:actor AND id=?").run(id);
  }

  /** Instance-wide hard spend cap. This aggregate is not a tenant listing or a job detail. */
  instanceCapAllows(day: string, credits: number, cap: number): boolean {
    this.assertActive();
    const total = Number(this.#db.prepare("SELECT COALESCE(SUM(credits),0) AS n FROM generation_spend WHERE day=?").get(day)!.n);
    return total + credits <= cap;
  }

  /** References without a private row may refer to the immutable shared library. Known foreign private ids are refused. */
  assertItemReference(id: string): void {
    this.assertActive();
    if (this.prepare("SELECT 1 FROM items WHERE workspace_id=:workspace AND id=?").get(id)) return;
    if (strictWorkspace()) {
      if (!getLibrary().summary(id)) throw new StoreAccessError(404);
      return;
    }
    if (this.#db.prepare("SELECT 1 FROM items WHERE id=? AND workspace_id<>? LIMIT 1").get(id,this.scope.workspaceId) &&
        !getLibrary().summary(id)) throw new Error("item not in workspace");
  }

  assertBoardReference(id: string): void {
    this.assertActive();
    if (id === MADE_BOARD_ID || this.getBoard(id)) return;
    if (strictWorkspace()) {
      if (!getLibrary().board(id)) throw new StoreAccessError(404);
      return;
    }
    if (this.#db.prepare("SELECT 1 FROM boards WHERE id=? AND workspace_id<>? LIMIT 1").get(id,this.scope.workspaceId) &&
        !getLibrary().board(id)) throw new Error("board not in workspace");
  }

  private requireCanvasPhase():void {
    if(!this.#db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION))
      throw new Error("unmigrated stash.db; apply canvas migration phase");
  }

  /** Canvas references must point to a registered, live canvas. */
  assertCanvasReference(id: string): void {
    this.requireCanvasPhase();
    this.assertActive();
    if (this.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").get(id)) return;
    throw new StoreAccessError(404);
  }

  registerCanvas(id: string, title: string): void {
    this.requireCanvasPhase();
    this.transaction(() => {
      this.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES (:workspace,?,?,:actor,?) ON CONFLICT DO NOTHING")
        .run(id,title,new Date().toISOString());
      this.assertCanvasReference(id);
    });
  }

  /**
   * Workspace setup receipts live in a TEMP table on this connection only: never in the database file, gone when the
   * connection closes. Each call creates the table if missing (DDL inside a rolled-back transaction rolls back too)
   * and drops every receipt past its expiry.
   */
  prepareSetupReceipts(now: number): void {
    this.assertActive();
    this.#db.exec(SETUP_RECEIPT_SCHEMA);
    this.#db.prepare("DELETE FROM temp.workspace_setup_receipts WHERE expires <= ?").run(now);
  }

  listCanvases() {
    this.requireCanvasPhase();
    return this.prepare("SELECT id,title FROM canvases WHERE workspace_id=:workspace AND deleted_at IS NULL ORDER BY id").all();
  }

  /** Live canvases for the canvases page, newest first, with how many makes each holds. */
  listCanvasSummaries(): { id: string; title: string; createdAt: string; makes: number }[] {
    this.requireCanvasPhase();
    return (this.prepare(`SELECT c.id,c.title,c.created_at,
        (SELECT COUNT(*) FROM makes m WHERE m.workspace_id=c.workspace_id AND m.canvas_id=c.id) AS makes
      FROM canvases c WHERE c.workspace_id=:workspace AND c.deleted_at IS NULL ORDER BY c.created_at DESC,c.id`).all() as
      { id: string; title: string; created_at: string; makes: number }[])
      .map(row => ({ id: String(row.id), title: String(row.title), createdAt: String(row.created_at), makes: Number(row.makes) }));
  }

  /**
   * Soft-deletes a canvas: it leaves every list and its id answers 404. The triggers on `deleted_at` end its agent
   * runs and revoke its sync grants. The canvas document, its makes and its saved files stay on disk.
   */
  deleteCanvas(id: string): boolean {
    this.requireCanvasPhase();
    if (strictWorkspace()) this.assertOwner();
    return Number(this.prepare("UPDATE canvases SET deleted_at=? WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL")
      .run(new Date().toISOString(), id).changes) > 0;
  }

  saveBoardPairs(): { item_id: string; board_id: string }[] {
    return this.prepare("SELECT DISTINCT item_id, board_id FROM saves WHERE workspace_id=:workspace").all() as { item_id: string; board_id: string }[];
  }

  boardsOfItem(itemId: string): string[] {
    return this.prepare("SELECT DISTINCT board_id FROM saves WHERE workspace_id=:workspace AND item_id=?").all(itemId)
      .map(row=>String(row.board_id));
  }

  private toBoard(r: Row): Board {
    const count = this.prepare("SELECT count(*) AS n FROM saves WHERE workspace_id = :workspace AND board_id = ?").get(r.id as string) as { n: number };
    return {
      id: r.id as string,
      slug: r.slug as string,
      title: r.title as string,
      description: (r.description as string | null) ?? null,
      cover: (r.cover as string | null) ?? null,
      origin: "user",
      parentId: (r.parent_id as string | null) ?? null,
      isPrivate: r.is_private === 1,
      itemCount: Number(count.n),
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  listBoards(): Board[] {
    return (this.prepare("SELECT * FROM boards WHERE workspace_id = :workspace ORDER BY created_at").all() as Row[]).map((r) => this.toBoard(r));
  }

  getBoard(id: string): Board | null {
    const r = this.prepare("SELECT * FROM boards WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined;
    return r ? this.toBoard(r) : null;
  }

  createBoard(input: { title: string; description?: string | null; parentId?: string | null; isPrivate?: boolean }): Board {
    if (input.parentId && !this.getBoard(input.parentId)) throw new StoreAccessError(404);
    const id = uid("b");
    const now = new Date().toISOString();
    const slug = `${slugify(input.title)}-${id.slice(2, 8)}`;
    this
      .prepare("INSERT INTO boards (workspace_id, created_by, id, slug, title, description, parent_id, is_private, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,?,?,?,?,?)")
      .run(id, slug, input.title, input.description ?? null, input.parentId ?? null, input.isPrivate ? 1 : 0, now, now);
    return this.getBoard(id)!;
  }

  /** Runs `fn` as one atomic write (see runInTransaction); nested calls share the outer commit. */
  transaction<T>(fn: () => T): T {
    return runInTransaction(this.#db, () => { this.assertActive(); return fn(); });
  }

  /**
   * Append items to a user board (idempotent per board+item+part). One call per request. `idOf` gives a save its id
   * (default: a random `s_<32 hex>`); the Savee sync uses it for placement ids it can recognise later.
   */
  addSaves(boardId: string, itemIds: string[], part: string | null = null, idOf: (itemId: string) => string = () => uid("s")): Save[] {
    this.transaction(() => {
      for (const id of itemIds) this.assertItemReference(id);
      if (!this.getBoard(boardId)) throw new Error(`unknown user board ${boardId}`);
      const last = this.prepare("SELECT ord FROM saves WHERE workspace_id = :workspace AND board_id = ? ORDER BY ord DESC LIMIT 1").get(boardId) as { ord: string } | undefined;
      let prev = last?.ord ?? null;
      const now = new Date().toISOString();
      const insert = this.prepare(
        "INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, :actor, ?,?,?,?,?,NULL,?) ON CONFLICT DO NOTHING",
      );
      for (const itemId of itemIds) {
        const ord = generateKeyBetween(prev, null);
        const res = insert.run(idOf(itemId), boardId, itemId, part, ord, now);
        if (Number(res.changes) > 0) prev = ord;
      }
      this.prepare("UPDATE boards SET updated_at = ? WHERE workspace_id = :workspace AND id = ?").run(now, boardId);
    });
    return this.listSaves(boardId).filter((s) => itemIds.includes(s.itemId) && s.part === part);
  }

  updateBoard(id: string, patch: { title?: string; description?: string | null; isPrivate?: boolean; cover?: string | null }): Board | null {
    return this.transaction(() => {
      const b = this.getBoard(id);
      if (!b) return null;
      if (patch.cover) this.assertItemReference(patch.cover);
      this
        .prepare("UPDATE boards SET title = ?, description = ?, is_private = ?, cover = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?")
        .run(
          patch.title ?? b.title,
          patch.description === undefined ? b.description : patch.description,
          (patch.isPrivate ?? b.isPrivate) ? 1 : 0,
          patch.cover === undefined ? b.cover : patch.cover,
          new Date().toISOString(),
          id,
        );
      return this.getBoard(id);
    });
  }

  /** Deletes a user board, its sub-boards and their saves (never items). */
  deleteBoard(id: string): boolean {
    if (strictWorkspace()) this.assertOwner();
    return Number(this.prepare("DELETE FROM boards WHERE workspace_id = :workspace AND id = ?").run(id).changes) > 0;
  }

  removeSaves(saveIds: string[]): number {
    return this.transaction(() => {
      if (strictWorkspace()) {
        const rows = saveIds.map(id=>this.prepare("SELECT created_by FROM saves WHERE workspace_id=:workspace AND id=?").get(id));
        if(rows.some(row=>row && row.created_by!==this.scope.userId)) throw new StoreAccessError(403);
        if(rows.some(row=>!row)) throw new StoreAccessError(404);
      }
      const del = this.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?");
      let n = 0;
      for (const id of saveIds) n += Number(del.run(id).changes);
      return n;
    });
  }

  /**
   * Custom sort: place a save between two neighbours on its board (null = edge). Returns the new order key.
   * `before` is the save that will precede it, `after` the one that will follow it. One neighbour is enough (the
   * other side is read from the board); when both are given they must be adjacent once the moved save is taken out.
   * Both null is only valid when the save is alone on its board.
   * Equal keys (from older writes) are rewritten for the whole board first, so the new key is always unique.
   */
  moveSave(saveId: string, before: string | null, after: string | null): string {
    const save = this.getSave(saveId);
    if (!save) throw new MoveSaveError(`unknown save ${saveId}`);
    if (before === saveId || after === saveId) throw new MoveSaveError("a save cannot be its own neighbour");
    let rest = this.listSaves(save.boardId).filter((s) => s.id !== saveId);
    const indexOf = (id: string) => {
      const i = rest.findIndex((s) => s.id === id);
      if (i < 0) throw new MoveSaveError(`neighbour ${id} is not on the same board`);
      return i;
    };
    let at: number;
    if (before !== null) {
      at = indexOf(before) + 1;
      if (after !== null && indexOf(after) !== at) throw new MoveSaveError("before and after are not adjacent");
    } else if (after !== null) {
      at = indexOf(after);
    } else {
      if (rest.length > 0) throw new MoveSaveError("give before or after: the board has other saves");
      at = 0;
    }
    return this.transaction(() => {
      if (rest.some((s, i) => i > 0 && rest[i - 1]!.order >= s.order)) {
        const keys = generateNKeysBetween(null, null, rest.length);
        const set = this.prepare("UPDATE saves SET ord = ? WHERE workspace_id = :workspace AND id = ?");
        rest = rest.map((s, i) => {
          set.run(keys[i]!, s.id);
          return { ...s, order: keys[i]! };
        });
      }
      const ord = generateKeyBetween(rest[at - 1]?.order ?? null, rest[at]?.order ?? null);
      this.prepare("UPDATE saves SET ord = ? WHERE workspace_id = :workspace AND id = ?").run(ord, saveId);
      return ord;
    });
  }

  private toSave(r: Row): Save {
    return {
      id: r.id as string,
      boardId: r.board_id as string,
      itemId: r.item_id as string,
      part: (r.part as string | null) ?? null,
      order: r.ord as string,
      note: (r.note as string | null) ?? null,
      savedAt: r.saved_at as string,
    };
  }

  /**
   * Which user boards hold each of these items as a whole-item save (part null), for the result cards' Saved state
   * after a reload. Items with no such save are left out. At most SAVED_ITEMS_MAX ids are asked at once.
   */
  savedBoardsOf(itemIds: readonly string[]): { itemId: string; boardIds: string[] }[] {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return [];
    if (ids.length > SAVED_ITEMS_MAX) throw new Error(`at most ${SAVED_ITEMS_MAX} item ids`);
    const rows = this
      .prepare(`SELECT item_id, board_id FROM saves WHERE workspace_id = :workspace AND part IS NULL AND item_id IN (${ids.map(() => "?").join(",")}) ORDER BY item_id, board_id`)
      .all(...ids) as { item_id: string; board_id: string }[];
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.item_id, [...(out.get(r.item_id) ?? []), r.board_id]);
    return [...out].map(([itemId, boardIds]) => ({ itemId, boardIds }));
  }

  listSaves(boardId: string): Save[] {
    return (this.prepare("SELECT * FROM saves WHERE workspace_id = :workspace AND board_id = ? ORDER BY ord").all(boardId) as Row[]).map((r) => this.toSave(r));
  }

  getSave(id: string): Save | null {
    const r = this.prepare("SELECT * FROM saves WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined;
    return r ? this.toSave(r) : null;
  }

  /**
   * Store a user item (validated). Overwrites by id. Only refs the stored row does not already hold are checked, so
   * an item that points at a since-deleted user item stays editable (deleteItem leaves such refs in place).
   */
  putItem(item: StashItem): StashItem {
    const parsed = StashItemSchema.parse(item);
    this.transaction(() => {
      const prev = this.getItem(parsed.id);
      const held = new Set(prev ? itemRefs(prev) : []);
      for (const ref of new Set(itemRefs(parsed))) if (ref && !held.has(ref)) this.assertItemReference(ref);
      for (const boardId of parsed.boards) this.assertBoardReference(boardId);
      const now = new Date().toISOString();
      this
        .prepare(
          "INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,?,?) ON CONFLICT(workspace_id, id) DO UPDATE SET kind=excluded.kind, json=excluded.json, updated_at=excluded.updated_at",
        )
        .run(parsed.id, parsed.kind, JSON.stringify(parsed), parsed.createdAt ?? now, now);
    });
    return parsed;
  }

  getItem(id: string): StashItem | null {
    const r = this.prepare("SELECT json FROM items WHERE workspace_id = :workspace AND id = ?").get(id) as { json: string } | undefined;
    return r ? StashItemSchema.parse(JSON.parse(r.json)) : null;
  }

  /**
   * Delete a user item and everything that points at it in this store: its saves on every board and its kit
   * memberships (as member or as kit), and any board cover set to it. Returns null when the id is not a user item. Files are the caller's job.
   */
  deleteItem(id: string): { removedSaves: number } | null {
    if (strictWorkspace()) this.assertOwner();
    if (!this.prepare("SELECT 1 FROM items WHERE workspace_id = :workspace AND id = ?").get(id)) return null;
    return this.transaction(() => {
      const removedSaves = Number(this.prepare("DELETE FROM saves WHERE workspace_id = :workspace AND item_id = ?").run(id).changes);
      this.prepare("DELETE FROM memberships WHERE workspace_id = :workspace AND (item_id = ? OR kit_id = ?)").run(id, id);
      this.prepare("DELETE FROM items WHERE workspace_id = :workspace AND id = ?").run(id);
      this.prepare("UPDATE boards SET cover = NULL WHERE workspace_id = :workspace AND cover = ?").run(id);
      return { removedSaves };
    });
  }

  listItems(): StashItem[] {
    return (this.prepare("SELECT json FROM items WHERE workspace_id = :workspace ORDER BY created_at DESC").all() as { json: string }[]).map((r) =>
      StashItemSchema.parse(JSON.parse(r.json)),
    );
  }

  addMembership(m: Omit<Membership, "order">): Membership {
    return this.transaction(() => {
      this.assertItemReference(m.kitId);
      this.assertItemReference(m.itemId);
      const last = this.prepare("SELECT ord FROM memberships WHERE workspace_id = :workspace AND kit_id = ? ORDER BY ord DESC LIMIT 1").get(m.kitId) as { ord: string } | undefined;
      const order = generateKeyBetween(last?.ord ?? null, null);
      this
        .prepare(
          "INSERT INTO memberships (workspace_id, created_by, kit_id, item_id, part, role, ord) VALUES (:workspace, :actor, ?,?,?,?,?) ON CONFLICT DO UPDATE SET role = excluded.role",
        )
        .run(m.kitId, m.itemId, m.part, m.role, order);
      return { ...m, order };
    });
  }

  listMemberships(kitId: string): Membership[] {
    return (this.prepare("SELECT * FROM memberships WHERE workspace_id = :workspace AND kit_id = ? ORDER BY ord").all(kitId) as Row[]).map((r) => ({
      kitId: r.kit_id as string,
      itemId: r.item_id as string,
      part: (r.part as string | null) ?? null,
      role: r.role as string,
      order: r.ord as string,
    }));
  }
}

/**
 * One Store per database file per process. Kept on globalThis: Next can load this module once per route bundle, and
 * separate copies would open separate handles that race for the write lock.
 */
const SHARED = Symbol.for("stash.data.store");
type DatabaseEntry = { identity: IdentityStore; scopes: Map<string, Store> };
type SharedStores = Map<string, DatabaseEntry>;
function sharedStores(): SharedStores {
  const g = globalThis as typeof globalThis & { [SHARED]?: SharedStores };
  return (g[SHARED] ??= new Map());
}
function databaseEntry(path: string): DatabaseEntry {
  const stores = sharedStores();
  let entry = stores.get(path);
  if (!entry) {
    entry = { identity: openIdentityStore(path), scopes: new Map() };
    stores.set(path,entry);
  }
  return entry;
}
/** Authentication may look up identities before it has a workspace. */
export function getIdentityStore(): IdentityStore {
  return databaseEntry(defaultStorePath()).identity;
}
/** Required, immutable scope; cache is keyed by database and actor, never a current workspace. */
export function getStore(scope: StoreScope): Store {
  const path = defaultStorePath(), entry = databaseEntry(path);
  const key = JSON.stringify([scope.workspaceId,scope.userId]);
  let store = entry.scopes.get(key);
  if (!store) {
    store = new Store(scope,entry.identity.db,() => sharedStores().delete(path));
    entry.scopes.set(key,store);
  }
  return store;
}
