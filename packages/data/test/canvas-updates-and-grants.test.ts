import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentStore, CANVAS_UPDATES_READ_MAX_BYTES, CANVAS_UPDATE_SCHEMA, CanvasUpdatesTooLargeError, Store, WritePathError, canvasDbPath, checkSyncGrant,
  ensurePersonalOwner, mintSyncGrant, openIdentityStore, readStoredCanvasRows, readStoredCanvasUpdates, releaseSyncGrant, storedCanvasRevisions,
} from "../src";
import { hex32, makeJob } from "./fixture-store";

afterEach(() => { vi.unstubAllEnvs(); });

/** What `fn` throws (fails the test when it returns). */
const thrownBy = (fn: () => unknown): unknown => {
  try { fn(); } catch (e) { return e; }
  throw new Error("expected a throw");
};

describe("canvasDbPath", () => {
  it("reads STASH_CANVAS_DB, and refuses a path inside the read-only data home", () => {
    const path = join(mkdtempSync(join(tmpdir(), "canvas-")), "canvas.db");
    vi.stubEnv("STASH_CANVAS_DB", path);
    expect(canvasDbPath()).toBe(path);
    vi.stubEnv("STASH_CANVAS_DB", join(process.env.STASH_DATA_HOME!, "canvas.db"));
    expect(() => canvasDbPath()).toThrow(WritePathError);
  });
});

describe("readStoredCanvasUpdates", () => {
  it("reads one canvas's root document updates, oldest first, without writing", () => {
    const path = join(mkdtempSync(join(tmpdir(), "canvas-")), "canvas.db"), db = new DatabaseSync(path);
    db.exec(CANVAS_UPDATE_SCHEMA);
    const add = db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,0)");
    add.run("project:cv1", "w1", "cv1", null, new Uint8Array([1]));
    add.run("project:cv1", "w1", "cv1", "sub", new Uint8Array([9])); // a subdocument's
    add.run("project:cv1", "w2", "cv1", null, new Uint8Array([8])); // another workspace's
    add.run("project:cv2", "w1", "cv2", null, new Uint8Array([7])); // another canvas's
    add.run("other:cv1", "w1", "cv1", null, new Uint8Array([6])); // another document's on this canvas
    add.run("project:cv1", "w1", "cv1", null, new Uint8Array([2, 3]));
    db.close();
    vi.stubEnv("STASH_CANVAS_DB", path);
    const read = readStoredCanvasUpdates("project:cv1", "w1", "cv1");
    expect(read.map((u) => [...u])).toEqual([[1], [2, 3]]);
    expect(read.every((u) => u instanceof Uint8Array)).toBe(true);
    expect(readStoredCanvasUpdates("project:cv3", "w1", "cv3")).toEqual([]);
  });

  it("throws SQLite's own error when the canvas database cannot be read, and creates no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "canvas-")), missing = join(dir, "missing.db"), folder = join(dir, "folder.db");
    mkdirSync(folder);
    vi.stubEnv("STASH_CANVAS_DB", missing);
    expect(thrownBy(() => readStoredCanvasUpdates("project:cv1", "w1", "cv1"))).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 14 }); // SQLITE_CANTOPEN
    vi.stubEnv("STASH_CANVAS_DB", folder);
    expect(thrownBy(() => readStoredCanvasUpdates("project:cv1", "w1", "cv1"))).toMatchObject({ code: "ERR_SQLITE_ERROR" });
    expect(existsSync(missing)).toBe(false);
  });

  it("reads at most its byte budget, and past it throws without returning any update", () => {
    const path = join(mkdtempSync(join(tmpdir(), "canvas-")), "canvas.db"), db = new DatabaseSync(path);
    db.exec(CANVAS_UPDATE_SCHEMA);
    const add = db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES ('project:cv1','w1','cv1',NULL,?,0)");
    for (const n of [3, 4, 5]) add.run(new Uint8Array(n).fill(n));
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES ('project:cv2','w1','cv2',NULL,?,0)").run(new Uint8Array(100));
    db.close();
    vi.stubEnv("STASH_CANVAS_DB", path);
    expect(CANVAS_UPDATES_READ_MAX_BYTES).toBe(64 * 1024 * 1024);
    // 12 bytes in all: a budget of exactly that reads every update; a byte less reads none.
    expect(readStoredCanvasUpdates("project:cv1", "w1", "cv1", 12).map((u) => u.length)).toEqual([3, 4, 5]);
    expect(readStoredCanvasUpdates("project:cv1", "w1", "cv1").map((u) => u.length)).toEqual([3, 4, 5]);
    for (const budget of [11, 6, 0]) {
      const e = thrownBy(() => readStoredCanvasUpdates("project:cv1", "w1", "cv1", budget));
      expect(e).toBeInstanceOf(CanvasUpdatesTooLargeError);
      expect(e).toMatchObject({ code: "ERR_STASH_CANVAS_UPDATES_TOO_LARGE", status: 413, canvasId: "cv1", maxBytes: budget });
    }
    // Another canvas's updates count against nothing here, and one update alone past the budget is refused too.
    expect(readStoredCanvasUpdates("project:cv1", "w1", "cv1", 12)).toHaveLength(3);
    expect(thrownBy(() => readStoredCanvasUpdates("project:cv2", "w1", "cv2", 99))).toBeInstanceOf(CanvasUpdatesTooLargeError);
    expect(readStoredCanvasUpdates("project:cv3", "w1", "cv3", 0)).toEqual([]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => readStoredCanvasUpdates("project:cv1", "w1", "cv1", bad)).toThrow(RangeError);
  });
});

describe("storedCanvasRevisions and readStoredCanvasRows", () => {
  /** A canvas database with the sync server's table, and its append and compaction (apps/sync store.ts). */
  const canvasDb = () => {
    const path = join(mkdtempSync(join(tmpdir(), "canvas-")), "canvas.db"), db = new DatabaseSync(path);
    db.exec(CANVAS_UPDATE_SCHEMA);
    const insert = db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,0)");
    const append = (ws: string, canvasId: string, n: number, subdoc: string | null = null) =>
      Number(insert.run(`workspace:${ws}:project:${canvasId}${subdoc ? `:doc:${subdoc}` : ""}`, ws, canvasId, subdoc, new Uint8Array(n).fill(n)).lastInsertRowid);
    const compact = (ws: string, canvasId: string, n: number) => {
      db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND name=?").run(ws, `workspace:${ws}:project:${canvasId}`);
      return append(ws, canvasId, n);
    };
    vi.stubEnv("STASH_CANVAS_DB", path);
    return { db, append, compact };
  };

  it("gives each canvas root document of the workspace its row count and last seq, subdocuments and other workspaces left out", () => {
    const { db, append, compact } = canvasDb();
    const [a1, , a3] = [append("w1", "cv1", 1), append("w1", "cv1", 2), append("w1", "cv1", 3)];
    const b1 = append("w1", "cv-2_x", 4);
    append("w1", "cv1", 5, "sub-guid-1"); // a subdocument's
    append("w2", "cv1", 6); // another workspace's
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES ('project:cv3','w1','cv3',NULL,x'07',0)").run(); // not a canvas name
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES ('workspace:w2:project:cv4','w1','cv4',NULL,x'07',0)").run(); // another workspace's name
    expect(a1).toBeLessThan(a3);
    expect([...storedCanvasRevisions("w1")].sort()).toEqual([["cv-2_x", { count: 1, lastSeq: b1 }], ["cv1", { count: 3, lastSeq: a3 }]]);
    expect([...storedCanvasRevisions("w3")]).toEqual([]);
    // Compacting deletes the rows and appends one: a new last seq, so a new revision even at the same count.
    const c = compact("w1", "cv-2_x", 9);
    expect(storedCanvasRevisions("w1").get("cv-2_x")).toEqual({ count: 1, lastSeq: c });
    db.close();
  });

  it("reads the rows past a seq with how many it holds up to it, and tells appends from a compaction", () => {
    const { db, append, compact } = canvasDb();
    const name = "workspace:w1:project:cv1", read = (opts?: { afterSeq?: number; maxBytes?: number }) => {
      const { kept, rows } = readStoredCanvasRows(name, "w1", "cv1", opts);
      return { kept, rows: rows.map((r) => [r.seq, r.data.length]) };
    };
    const [s1, s2] = [append("w1", "cv1", 3), append("w1", "cv1", 4)];
    append("w1", "cv1", 7, "sub-guid-1"); // a subdocument's: never read
    expect(read()).toEqual({ kept: 0, rows: [[s1, 3], [s2, 4]] });
    const was = storedCanvasRevisions("w1").get("cv1")!;
    // Only appends since: kept is the earlier count, and only the new rows are read.
    const s3 = append("w1", "cv1", 5);
    expect(read({ afterSeq: was.lastSeq })).toEqual({ kept: was.count, rows: [[s3, 5]] });
    expect(readStoredCanvasUpdates(name, "w1", "cv1").map((u) => u.length)).toEqual([3, 4, 5]);
    // The byte budget counts only the rows returned.
    expect(read({ afterSeq: s1, maxBytes: 9 })).toEqual({ kept: 1, rows: [[s2, 4], [s3, 5]] });
    expect(thrownBy(() => read({ afterSeq: s1, maxBytes: 8 }))).toMatchObject({ code: "ERR_STASH_CANVAS_UPDATES_TOO_LARGE", maxBytes: 8, canvasId: "cv1" });
    // A compaction since: kept no longer matches the earlier count.
    const s4 = compact("w1", "cv1", 6);
    expect(read({ afterSeq: was.lastSeq })).toEqual({ kept: 0, rows: [[s4, 6]] });
    expect(read({ afterSeq: s4 })).toEqual({ kept: 1, rows: [] });
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => readStoredCanvasRows(name, "w1", "cv1", { afterSeq: bad })).toThrow(RangeError);
      expect(() => readStoredCanvasRows(name, "w1", "cv1", { maxBytes: bad })).toThrow(RangeError);
    }
    db.close();
  });

  it("throws SQLite's own error when the canvas database cannot be read, and creates no file", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "canvas-")), "missing.db");
    vi.stubEnv("STASH_CANVAS_DB", missing);
    expect(thrownBy(() => storedCanvasRevisions("w1"))).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 14 });
    expect(thrownBy(() => readStoredCanvasRows("workspace:w1:project:cv1", "w1", "cv1"))).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 14 });
    expect(existsSync(missing)).toBe(false);
  });
});

describe("releaseSyncGrant", () => {
  it("deletes the grant for its token, and does nothing for a token of the wrong shape or one already released", () => {
    const identity = openIdentityStore(":memory:");
    try {
      const scope = ensurePersonalOwner(identity), store = new Store(scope, identity.db), agent = new AgentStore(store);
      store.registerCanvas("one", "One");
      const id = `g_${hex32("a")}`, now = new Date().toISOString();
      agent.putJob(makeJob({ id, status: "in_progress", canvasId: "one", createdAt: now, updatedAt: now }));
      const mint = () => mintSyncGrant(identity, { ...scope, canvasId: "one", sessionId: null, jobId: id, purpose: "job" }, "google")!;
      const [g1, g2] = [mint(), mint()], count = () => Number(identity.db.prepare("SELECT COUNT(*) AS n FROM sync_grants").get()!.n);
      expect([checkSyncGrant(identity, g1.token, "google") !== null, count()]).toEqual([true, 2]);
      releaseSyncGrant(identity, "not a token");
      releaseSyncGrant(identity, g1.token);
      releaseSyncGrant(identity, g1.token);
      expect([checkSyncGrant(identity, g1.token, "google", false), checkSyncGrant(identity, g2.token, "google") !== null, count()]).toEqual([null, true, 1]);
    } finally { identity.db.close(); }
  });
});
