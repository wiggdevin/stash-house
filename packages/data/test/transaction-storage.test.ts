import { constants } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TransactionLostError, TransactionRollbackError, agentChangeMarks, createBoardWithChange, markAgentChange, readBoardRow } from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Real storage exhaustion: the in-memory database may grow only a few pages past what it holds, so a big row fills
 * it mid-transaction and SQLite rolls the whole transaction back by itself (SQLITE_FULL, errcode 13).
 */
const FULL = { errcode: 13, message: "database or disk is full" };
const room = (s: FixtureStore, pages: number) => s.db.exec(`PRAGMA max_page_count=${Number(s.db.prepare("PRAGMA page_count").get()!.page_count) + pages}`);
const noLimit = (s: FixtureStore) => s.db.exec("PRAGMA max_page_count=1073741823");
const errorOf = (fn: () => unknown): { errcode?: number; message: string } => {
  try { fn(); } catch (e) { return e as { errcode?: number; message: string }; }
  throw new Error("expected a storage error");
};
const storageError = (fn: () => unknown) => { const e = errorOf(fn); return { errcode: e.errcode, message: e.message }; };
const boardCount = (s: FixtureStore) => Number(s.db.prepare("SELECT COUNT(*) AS n FROM boards").get()!.n);
const big = "x".repeat(200_000);
/**
 * A big row in a plain table: SQLite rolls the whole transaction back by itself when it fills the database. (A row
 * table's insert, inside a savepoint, runs its row triggers (row-instances.ts) under a statement journal, since the
 * table has foreign keys too: SQLite then rolls back only that statement, and the transaction goes on.)
 */
const fill = (s: FixtureStore) => { s.db.exec("CREATE TABLE IF NOT EXISTS blobs(text TEXT)"); return () => { s.db.prepare("INSERT INTO blobs VALUES (?)").run(big); }; };
const blobCount = (s: FixtureStore) => Number(s.db.prepare("SELECT COUNT(*) AS n FROM blobs").get()!.n);

describe("a transaction SQLite rolled back by itself (disk full)", () => {
  it("throws the storage error, not a failed second rollback, on every retry, and the retry commits once there is room", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    room(s, 4);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(storageError(() => s.transaction(() => { createBoardWithChange(s, { title: "Big", description: big }); markAgentChange(s, "r_1", 1); }))).toEqual(FULL);
      expect([s.db.isTransaction, boardCount(s), agentChangeMarks(s, "r_1").size]).toEqual([false, 0, 0]);
    }
    noLimit(s);
    const { board } = s.transaction(() => { const made = createBoardWithChange(s, { title: "Big", description: big }); markAgentChange(s, "r_1", 1); return made; });
    expect([readBoardRow(s, board.id)?.description?.length, [...agentChangeMarks(s, "r_1")]]).toEqual([big.length, [1]]);
  });

  it("throws it from a nested transaction and every level around it, and the store works again after", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    room(s, 4);
    expect(storageError(() => s.transaction(() => s.transaction(() => s.transaction(() => s.createBoard({ title: "Big", description: big })))))).toEqual(FULL);
    expect([s.db.isTransaction, boardCount(s)]).toEqual([false, 0]);
    noLimit(s);
    s.transaction(() => s.transaction(() => s.createBoard({ title: "Big", description: big })));
    expect(boardCount(s)).toBe(1);
  });

  it("commits nothing a level wrote after catching it, refuses every new nested level, and still ends with it", () => {
    for (const catchAt of [0, 1]) {
      const s = fixtureStore();
      s.ensureAgentFirstTables();
      s.db.exec("CREATE TABLE notes(text TEXT)");
      const notes = () => s.db.prepare("SELECT text FROM notes").all().map((r) => r.text), write = fill(s);
      room(s, 4);
      let finished = false;
      const body = () => {
        s.db.prepare("INSERT INTO notes VALUES ('before')").run();
        expect(storageError(() => s.transaction(write))).toEqual(FULL);
        // The transaction is gone: what follows runs in one that only rolls back.
        s.db.prepare("INSERT INTO notes VALUES ('after')").run();
        expect([s.db.isTransaction, notes()]).toEqual([true, ["after"]]);
        // Store writes open a nested level, so they are refused with the same error.
        let ran = false;
        expect(storageError(() => s.transaction(() => { ran = true; }))).toEqual(FULL);
        expect(ran).toBe(false);
        expect(storageError(() => s.createBoard({ title: "Board after" }))).toEqual(FULL);
        finished = true;
        return "finished";
      };
      expect(storageError(() => s.transaction(() => (catchAt === 0 ? body() : s.transaction(body))))).toEqual(FULL);
      expect([finished, s.db.isTransaction, boardCount(s), blobCount(s), notes()]).toEqual([true, false, 0, 0, []]);
      noLimit(s);
      expect(s.transaction(() => s.transaction(() => s.createBoard({ title: "Later" })).title)).toBe("Later");
      expect(boardCount(s)).toBe(1);
    }
  });

  it("ends with the storage error even when a level turns it into an error of its own", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    const write = fill(s);
    room(s, 4);
    const turn = () => { try { s.transaction(write); } catch { throw new Error("could not write the row"); } };
    expect(storageError(() => s.transaction(turn))).toEqual(FULL);
    expect([s.db.isTransaction, blobCount(s)]).toEqual([false, 0]);
    // A nested level that does so ends with it too, as the level around it sees.
    let seen: unknown;
    expect(storageError(() => s.transaction(() => { seen = storageError(() => s.transaction(turn)); }))).toEqual(FULL);
    expect(seen).toEqual(FULL);
    expect([s.db.isTransaction, blobCount(s)]).toEqual([false, 0]);
  });

  it("makes lazily created tables again after an inner level lost the transaction that made them", () => {
    const s = fixtureStore(), has = () => s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_change_marks'").get() !== undefined;
    room(s, 40);
    expect(storageError(() => s.transaction(() => { markAgentChange(s, "r_2", 1); s.transaction(() => s.createBoard({ title: "Big", description: "y".repeat(2_000_000) })); }))).toEqual(FULL);
    expect([s.db.isTransaction, has()]).toEqual([false, false]);
    noLimit(s);
    markAgentChange(s, "r_2", 2);
    expect([...agentChangeMarks(s, "r_2")]).toEqual([2]);
  });
});

/**
 * Denies the next `times` rollbacks of one kind through SQLite's authorizer: "transaction" for ROLLBACK, "savepoint"
 * for ROLLBACK TO. Returns how many denials are left.
 */
function denyRollbacks(s: FixtureStore, kind: "transaction" | "savepoint", times: number): () => number {
  let left = times;
  s.db.setAuthorizer((action, operation) => {
    const hit = operation === "ROLLBACK" && action === (kind === "transaction" ? constants.SQLITE_TRANSACTION : constants.SQLITE_SAVEPOINT);
    if (hit && left > 0) { left--; return constants.SQLITE_DENY; }
    return constants.SQLITE_OK;
  });
  return () => left;
}
const marks = (s: FixtureStore, runId = "r_1") => [...agentChangeMarks(s, runId)];
const caught = (fn: () => unknown): unknown => { try { fn(); } catch (e) { return e; } return undefined; };

describe("a rollback that fails", () => {
  it("rolls a level back on the second try, so the level around it commits only its own write", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    const left = denyRollbacks(s, "savepoint", 1);
    let inner: unknown;
    s.transaction(() => {
      inner = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); throw new Error("inner"); }));
      markAgentChange(s, "r_1", 2);
    });
    expect([(inner as Error).message, left(), s.db.isTransaction, marks(s)]).toEqual(["inner", 0, false, [2]]);
  });

  it("dooms the transaction when a level cannot be rolled back: every level around it ends with that, and nothing commits", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    denyRollbacks(s, "savepoint", Infinity);
    let inner: unknown, refused: unknown;
    const outer = caught(() => s.transaction(() => {
      inner = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); throw new Error("inner"); }));
      refused = caught(() => markAgentChange(s, "r_1", 2));
      return "done";
    }));
    expect(inner).toBeInstanceOf(TransactionRollbackError);
    expect([((inner as Error).cause as Error).message, String((inner as TransactionRollbackError).rollbackError)]).toEqual(["inner", expect.stringContaining("not authorized")]);
    expect([refused, outer]).toEqual([inner, inner]);
    s.db.setAuthorizer(null);
    expect([s.db.isTransaction, marks(s)]).toEqual([false, []]);
  });

  it("dooms the transaction before it describes the error, even for a thrown value with no text", () => {
    // No prototype, and a proxy that throws on every look (instanceof, toString, any property).
    const hostile = new Proxy({}, { get() { throw new Error("no"); }, getPrototypeOf() { throw new Error("no"); }, has() { throw new Error("no"); } });
    for (const bare of [Object.create(null) as object, hostile]) {
      const s = fixtureStore();
      s.ensureAgentFirstTables();
      denyRollbacks(s, "savepoint", Infinity);
      let inner: unknown;
      const outer = caught(() => s.transaction(() => {
        inner = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); throw bare; }));
      }));
      s.db.setAuthorizer(null);
      expect(inner).toBeInstanceOf(TransactionRollbackError);
      expect([(inner as Error).cause === bare, outer === inner, typeof (inner as Error).message]).toEqual([true, true, "string"]);
      expect([s.db.isTransaction, marks(s)]).toEqual([false, []]);
    }
  });

  it("rolls a whole transaction back on the second try, leaving none open, and throws the error that got there", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    const left = denyRollbacks(s, "transaction", 1);
    const e = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); throw new Error("outer"); }));
    expect([(e as Error).message, left(), s.db.isTransaction, marks(s)]).toEqual(["outer", 0, false, []]);
  });

  it("reports a transaction it cannot roll back, and rolls it back before anything else runs", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    denyRollbacks(s, "transaction", Infinity);
    const e = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); throw new Error("outer"); }));
    expect(e).toBeInstanceOf(TransactionRollbackError);
    expect(((e as Error).cause as Error).message).toBe("outer");
    expect(s.db.isTransaction).toBe(true);
    // Still refused: the next transaction cannot start on top of it, and commits nothing of it.
    expect(String(caught(() => s.transaction(() => markAgentChange(s, "r_1", 2))))).toContain("not authorized");
    s.db.setAuthorizer(null);
    expect([marks(s), s.db.isTransaction]).toEqual([[], false]);
    s.transaction(() => markAgentChange(s, "r_1", 3));
    expect(marks(s)).toEqual([3]);
  });

  it("dooms the transaction when a level's savepoint is gone, and keeps the error that got there as the cause", () => {
    const s = fixtureStore();
    const e = caught(() => s.transaction(() => s.transaction(() => { s.db.exec("RELEASE stash_sp_1"); throw new Error("first"); })));
    expect(e).toBeInstanceOf(TransactionRollbackError);
    expect([((e as Error).cause as Error).message, String((e as TransactionRollbackError).rollbackError), s.db.isTransaction])
      .toEqual(["first", expect.stringContaining("no such savepoint"), false]);
  });
});

describe("a transaction SQLite rolled back while the code inside caught the error", () => {
  /** Room for nothing more: a 128 KiB blob fills the database, and SQLite rolls the transaction back (Devin's case). */
  const full = (s: FixtureStore) => { s.ensureAgentFirstTables(); s.db.exec("CREATE TABLE blobs(b BLOB)"); room(s, 0); };
  const blob = (s: FixtureStore) => s.db.prepare("INSERT INTO blobs VALUES (zeroblob(131072))").run();

  it("refuses the next store write with a lost-transaction error, commits nothing, and the retry commits once there is room", () => {
    const s = fixtureStore();
    full(s);
    for (let attempt = 0; attempt < 3; attempt++) {
      let swallowed: unknown;
      const e = caught(() => s.transaction(() => {
        markAgentChange(s, "r_1", 1);
        swallowed = caught(() => blob(s));
        markAgentChange(s, "r_1", 2);
      }));
      expect([(swallowed as { errcode?: number }).errcode, e instanceof TransactionLostError, (e as TransactionLostError).code]).toEqual([13, true, "ERR_STASH_TRANSACTION_LOST"]);
      expect([s.db.isTransaction, marks(s)]).toEqual([false, []]);
    }
    noLimit(s);
    s.transaction(() => { markAgentChange(s, "r_1", 1); blob(s); markAgentChange(s, "r_1", 2); });
    expect(marks(s)).toEqual([1, 2]);
  });

  it("notices it when the callback returns, at the outer level and at a nested one", () => {
    for (const nested of [false, true]) {
      const s = fixtureStore();
      full(s);
      const swallow = () => { caught(() => blob(s)); return "returned"; };
      const e = caught(() => s.transaction(() => { markAgentChange(s, "r_1", 1); return nested ? s.transaction(swallow) : swallow(); }));
      expect([e instanceof TransactionLostError, s.db.isTransaction, marks(s)]).toEqual([true, false, []]);
    }
  });

  it("makes no lazily created table after the loss", () => {
    const s = fixtureStore(), has = () => s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_change_marks'").get() !== undefined;
    s.db.exec("CREATE TABLE blobs(b BLOB)");
    room(s, 40);
    const e = caught(() => s.transaction(() => { caught(() => s.db.prepare("INSERT INTO blobs VALUES (zeroblob(2000000))").run()); markAgentChange(s, "r_1", 1); }));
    expect([e instanceof TransactionLostError, s.db.isTransaction, has()]).toEqual([true, false, false]);
  });

  it("lets no expired setup receipt go after an INSERT OR ROLLBACK the code inside caught", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    s.prepareSetupReceipts(0);
    s.db.prepare("INSERT INTO temp.workspace_setup_receipts VALUES (?, ?, 'q_1', 'digest', 1, 'b_1', 'cv_1', 0, 0)").run(s.scope.workspaceId, s.scope.userId);
    s.db.exec("CREATE TABLE once(x INTEGER UNIQUE); INSERT INTO once VALUES (1)");
    let swallowed: unknown, prepared: unknown;
    const e = caught(() => s.transaction(() => {
      markAgentChange(s, "r_1", 1);
      swallowed = caught(() => s.db.exec("INSERT OR ROLLBACK INTO once VALUES (1)"));
      prepared = caught(() => s.prepareSetupReceipts(100));
    }));
    expect([String(swallowed), prepared instanceof TransactionLostError, e]).toEqual([expect.stringContaining("UNIQUE"), true, prepared]);
    expect([s.db.isTransaction, marks(s), s.db.prepare("SELECT request_id FROM temp.workspace_setup_receipts").all().map((r) => r.request_id)]).toEqual([false, [], ["q_1"]]);
  });

  it("keeps a trigger's RAISE(ROLLBACK) through a store read as the error every later step ends with", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    s.db.exec("CREATE TABLE notes(workspace_id TEXT, text TEXT)");
    s.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON notes WHEN NEW.text = 'boom' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END");
    let raised: unknown, read: unknown, listed: unknown;
    const e = caught(() => s.transaction(() => {
      markAgentChange(s, "r_1", 1);
      raised = caught(() => s.prepare("INSERT INTO notes VALUES (:workspace, ?) RETURNING text").get("boom"));
      read = caught(() => agentChangeMarks(s, "r_1"));
      listed = caught(() => s.prepare("SELECT text FROM notes WHERE workspace_id=:workspace").all());
      markAgentChange(s, "r_1", 2);
    }));
    expect((raised as Error).message).toBe("boom");
    // Checked out here: inside, a failed expectation would itself end with the error that doomed the transaction.
    expect([read, listed, e]).toEqual([raised, raised, raised]);
    expect([s.db.isTransaction, marks(s), s.db.prepare("SELECT COUNT(*) AS n FROM notes").get()!.n]).toEqual([false, [], 0]);
  });
});

describe("Store.inTransaction", () => {
  it("is true inside any open transaction on the store's connection, and false outside", () => {
    const s = fixtureStore();
    const seen: boolean[] = [s.inTransaction];
    s.transaction(() => { seen.push(s.inTransaction); s.transaction(() => seen.push(s.inTransaction)); seen.push(s.inTransaction); });
    seen.push(s.inTransaction);
    s.db.exec("BEGIN");
    seen.push(s.inTransaction);
    s.db.exec("ROLLBACK");
    seen.push(s.inTransaction);
    expect(seen).toEqual([false, true, true, true, false, true, false]);
  });

  it("stays true in a level that caught a lost inner transaction, since what it writes there will not commit", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    const write = fill(s);
    room(s, 4);
    let inside: boolean | undefined;
    expect(storageError(() => s.transaction(() => {
      expect(storageError(() => s.transaction(write))).toEqual(FULL);
      inside = s.inTransaction;
    }))).toEqual(FULL);
    expect([inside, s.inTransaction]).toEqual([true, false]);
  });
});
