import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentStore, CANVAS_UPDATES_READ_MAX_BYTES, CANVAS_UPDATE_SCHEMA, CanvasUpdatesTooLargeError, Store, WritePathError, canvasDbPath, checkSyncGrant,
  ensurePersonalOwner, mintSyncGrant, openIdentityStore, readStoredCanvasUpdates, releaseSyncGrant,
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
