import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentStore, CANVAS_UPDATE_SCHEMA, Store, WritePathError, canvasDbPath, checkSyncGrant, ensurePersonalOwner, mintSyncGrant, openIdentityStore, readStoredCanvasUpdates, releaseSyncGrant } from "../src";
import { hex32, makeJob } from "./fixture-store";

afterEach(() => { vi.unstubAllEnvs(); });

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

  it("throws when the canvas database cannot be read, and creates no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "canvas-")), missing = join(dir, "missing.db"), folder = join(dir, "folder.db");
    mkdirSync(folder);
    for (const path of [missing, folder]) {
      vi.stubEnv("STASH_CANVAS_DB", path);
      expect(() => readStoredCanvasUpdates("project:cv1", "w1", "cv1")).toThrow();
    }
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
