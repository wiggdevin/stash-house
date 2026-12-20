import { describe, expect, it } from "vitest";
import { agentChangeMarks, createBoardWithChange, markAgentChange, readBoardRow } from "../src/index";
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
      const notes = () => s.db.prepare("SELECT text FROM notes").all().map((r) => r.text);
      room(s, 4);
      let finished = false;
      const body = () => {
        s.db.prepare("INSERT INTO notes VALUES ('before')").run();
        expect(storageError(() => s.transaction(() => s.createBoard({ title: "Big", description: big })))).toEqual(FULL);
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
      expect([finished, s.db.isTransaction, boardCount(s), notes()]).toEqual([true, false, 0, []]);
      noLimit(s);
      expect(s.transaction(() => s.transaction(() => s.createBoard({ title: "Later" })).title)).toBe("Later");
      expect(boardCount(s)).toBe(1);
    }
  });

  it("ends with the storage error even when a level turns it into an error of its own", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    room(s, 4);
    expect(storageError(() => s.transaction(() => {
      try { s.transaction(() => s.createBoard({ title: "Big", description: big })); } catch { throw new Error("could not make the board"); }
    }))).toEqual(FULL);
    expect([s.db.isTransaction, boardCount(s)]).toEqual([false, 0]);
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

describe("a rollback that fails itself", () => {
  it("reports the error that got there, not the failed rollback", () => {
    const s = fixtureStore();
    // The savepoint is gone, so rolling back to it fails ("no such savepoint").
    const e = errorOf(() => s.transaction(() => s.transaction(() => { s.db.exec("RELEASE stash_sp_1"); throw new Error("first"); })));
    expect([e.message, s.db.isTransaction]).toEqual(["first", false]);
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
    room(s, 4);
    let inside: boolean | undefined;
    expect(storageError(() => s.transaction(() => {
      expect(storageError(() => s.transaction(() => s.createBoard({ title: "Big", description: big })))).toEqual(FULL);
      inside = s.inTransaction;
    }))).toEqual(FULL);
    expect([inside, s.inTransaction]).toEqual([true, false]);
  });
});
