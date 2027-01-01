import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM tool without types
import { readFullBackup, takeFullBackup } from "../../../tools/backup/core.mjs";
import { FIXTURES } from "@stash/schema/fixtures";
import {
  AgentStore, buildUserItem, checkAgentChangeRevert, deleteUploads, findApprovalRetiredBy, openIdentityStore,
  recoverOutstandingGeneration, retireApprovalRecord, runInTransaction, saveApprovalRecord, saveUpload,
  sweepWorkspaceUploads, updatePicksWithChange, uploadExists,
} from "../src/index";
import { fixtureStore, hex32, PNG, type FixtureStore } from "./fixture-store";

const temps: string[] = [];
const stores: FixtureStore[] = [];
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };
const makeStore = (dir: string) => { const s = fixtureStore(join(dir, "stash.db")); stores.push(s); return s; };

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("data & backup audit regressions", () => {
  it("A1-2: AgentStore.putJob updates existing job after its canvas or source item was deleted", () => {
    const dir = tempDir("stash-data-a12-");
    const s = makeStore(dir);
    const agent = new AgentStore(s);
    const src = s.putItem(buildUserItem({ kind: "image", title: "Ref", payload: { media: { root: "remote", url: "https://example.com/a.png" }, width: 10, height: 10 } }));
    s.registerCanvas("c1", "Board");
    const jobId = `g_${hex32("1")}`;
    const baseJob = {
      id: jobId, status: "initiated" as const, provider: "mock" as const, model: "mock",
      mode: "generate" as const, prompt: "sunset", canvasId: "c1", sources: [{ itemId: src.id, part: null }], credits: 1,
      itemId: `u_${hex32("9")}`, nodeId: "n1", requestedBy: "personal", errorCode: null,
      createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    };
    agent.putJob(baseJob);
    s.deleteCanvas("c1");
    s.deleteItem(src.id);

    expect(() => agent.putJob({ ...baseJob, status: "in_progress", updatedAt: "2027-01-01T00:01:00.000Z" })).not.toThrow();
    expect(agent.getJob(jobId)?.status).toBe("in_progress");
  });

  it("A1-3: recoverOutstandingGeneration skips followAccepted jobs whose generated item already saved", () => {
    const dir = tempDir("stash-data-a13-");
    const dbPath = join(dir, "stash.db");
    const s = makeStore(dir);
    const agent = new AgentStore(s);
    s.registerCanvas("c1", "Board");
    const jobId = `g_${hex32("2")}`;
    const baseItem = buildUserItem({
      kind: "image", title: "Gen", payload: { media: { root: "remote", url: "https://example.com/g.png" }, width: 10, height: 10 },
    });
    const saved = s.putItem({
      ...baseItem,
      provenance: {
        ...baseItem.provenance,
        generation: {
          jobId, provider: "mock", model: "mock", mode: "generate", prompt: "hi", sourceItemIds: [],
        },
      },
    });
    agent.putJob({
      id: jobId, status: "in_progress", provider: "mock", model: "mock", mode: "generate",
      prompt: "hi", canvasId: "c1", sources: [], credits: 1, itemId: saved.id, nodeId: "n1",
      requestedBy: "personal", errorCode: null,
      createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    });
    const identity = openIdentityStore(dbPath);
    try {
      const entries = recoverOutstandingGeneration(identity, new Set(), true);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.job.status).toBe("in_progress");
      expect(agent.getJob(jobId)?.status).toBe("in_progress");
      expect(s.getItem(saved.id)).toBeDefined();
    } finally {
      identity.db.close();
    }
  });

  it("A1-7: findApprovalRetiredBy follows persisted replacement chains", () => {
    const dir = tempDir("stash-data-a17-");
    const s = makeStore(dir);
    const exp = "2028-01-01T00:00:00.000Z";
    saveApprovalRecord(s, { key: "k1", quote: { a: 1 }, expiresAt: exp });
    saveApprovalRecord(s, { key: "k2", quote: { a: 2 }, expiresAt: exp });
    expect(retireApprovalRecord(s, "k1", "k2")).toBe(true);
    expect(findApprovalRetiredBy(s, "k2")?.key).toBe("k1");
    expect(findApprovalRetiredBy(s, "k1")).toBeNull();
  });

  it("A2-2 & A2-10: saveUpload unlinks on rollback, deleteUploads/sweep defer unlink until commit, sweep preserves valid unregistered files", () => {
    const dir = tempDir("stash-data-a22-");
    const s = makeStore(dir);

    let rolledPath = "";
    expect(() => s.transaction(() => {
      rolledPath = saveUpload(PNG, s).path;
      expect(uploadExists(rolledPath, s)).toBe(true);
      expect(existsSync(join(dir, "store/workspaces/personal", rolledPath))).toBe(true);
      throw new Error("abort upload");
    })).toThrow("abort upload");
    expect(uploadExists(rolledPath, s)).toBe(false);
    expect(existsSync(join(dir, "store/workspaces/personal", rolledPath))).toBe(false);

    const kept = saveUpload(PNG, s).path;
    const keptAbs = join(dir, "store/workspaces/personal", kept);
    expect(() => s.transaction(() => {
      deleteUploads([kept], s);
      throw new Error("abort delete");
    })).toThrow("abort delete");
    expect(uploadExists(kept, s)).toBe(true);
    expect(existsSync(keptAbs)).toBe(true);

    expect(deleteUploads([kept], s)).toBe(1);
    expect(existsSync(keptAbs)).toBe(false);

    // Register an expired unreferenced upload + drop a valid-named unregistered upload beside it.
    const expired = saveUpload(PNG, s).path;
    const expiredAbs = join(dir, "store/workspaces/personal", expired);
    s.prepare("UPDATE uploads SET created_at=? WHERE workspace_id=:workspace AND path=?").run("2020-01-01T00:00:00.000Z", expired);
    const orphanRel = `uploads/u_${"a".repeat(32)}.png`;
    const orphanAbs = join(dir, "store/workspaces/personal", orphanRel);
    mkdirSync(join(dir, "store/workspaces/personal/uploads"), { recursive: true });
    writeFileSync(orphanAbs, PNG);

    // Nested sweep inside a rolled-back outer transaction must not delete the file on disk.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => runInTransaction(s.db, () => {
      sweepWorkspaceUploads({ db: s.db }, Date.parse("2027-01-01T00:00:00.000Z"));
      throw new Error("outer rollback");
    })).toThrow("outer rollback");
    expect(existsSync(expiredAbs)).toBe(true);
    expect(existsSync(orphanAbs)).toBe(true);

    // Top-level sweep removes expired tracked upload while warning & preserving the unregistered file.
    warn.mockClear();
    const swept = sweepWorkspaceUploads({ db: s.db }, Date.parse("2027-01-01T00:00:00.000Z"));
    expect(swept).toEqual([`personal/${expired}`]);
    expect(existsSync(expiredAbs)).toBe(false);
    expect(existsSync(orphanAbs)).toBe(true);
    expect(warn).toHaveBeenCalledWith("upload sweep preserved unregistered upload file", "personal", orphanRel);
  });

  it("store.onCommit/onRollback restore TX_DEPTH before hooks so DB calls inside hooks do not leak open transactions", () => {
    const dir = tempDir("stash-data-txdepth-");
    const s = makeStore(dir);
    let sawCommitBoards = 0;
    s.transaction(() => {
      s.createBoard({ title: "Committed" });
      s.onCommit(() => {
        expect(s.db.isTransaction).toBe(false);
        sawCommitBoards = s.listBoards().length;
        s.transaction(() => { s.createBoard({ title: "From Hook" }); });
      });
    });
    expect(sawCommitBoards).toBe(1);
    expect(s.db.isTransaction).toBe(false);
    expect(s.listBoards()).toHaveLength(2);

    let sawRollbackBoards = -1;
    expect(() => s.transaction(() => {
      s.onRollback(() => {
        expect(s.db.isTransaction).toBe(false);
        sawRollbackBoards = s.listBoards().length;
      });
      throw new Error("boom");
    })).toThrow("boom");
    expect(sawRollbackBoards).toBe(2);
    expect(s.db.isTransaction).toBe(false);
  });

  it("A2-7: pick undo refuses to restore a removed pick when a different item instance occupies the same id", () => {
    const dir = tempDir("stash-data-a27-");
    const s = makeStore(dir);
    s.registerCanvas("c1", "Board");
    const itemA = s.putItem(buildUserItem({
      kind: "image", title: "A", payload: { media: { root: "remote", url: "https://example.com/a.png" }, width: 10, height: 10 },
    }));
    updatePicksWithChange(s, "c1", (p) => p.add({ itemId: itemA.id, role: "hero" }));
    const { change } = updatePicksWithChange(s, "c1", (p) => p.remove(itemA.id));
    s.deleteItem(itemA.id);
    s.putItem({ ...itemA, createdAt: "2027-02-01T00:00:00.000Z", title: "Different B" });
    const conflicts = checkAgentChangeRevert(s, change);
    expect(conflicts.length).toBeGreaterThan(0);
  });

  it("A2-8 & A2-9: addSaves normalizes empty part string to null and addMembership returns existing ord on conflict", () => {
    const dir = tempDir("stash-data-a28-");
    const s = makeStore(dir);
    const board = s.createBoard({ title: "B" });
    const kit = s.putItem({ ...FIXTURES["design-kit"], id: `u_${hex32("a")}` });
    const item = s.putItem(buildUserItem({
      kind: "image", title: "Pic", payload: { media: { root: "remote", url: "https://example.com/p.png" }, width: 10, height: 10 },
    }));
    s.addSaves(board.id, [item.id], "");
    expect(s.listSaves(board.id)[0]?.part).toBeNull();
    expect(s.savedBoardsOf([item.id])).toEqual([{ itemId: item.id, boardIds: [board.id] }]);

    const m1 = s.addMembership({ kitId: kit.id, itemId: item.id, part: null, role: "hero" });
    const m2 = s.addMembership({ kitId: kit.id, itemId: item.id, part: null, role: "hero" });
    expect(m2.order).toBe(m1.order);
  });

  it("A2-3, A2-4, A2-12: backup validates library.json and personal workspace", async () => {
    const dir = tempDir("stash-backup-audit-");
    const live = join(dir, "live"), out = join(dir, "out"), lib = join(dir, "lib");
    mkdirSync(live, { recursive: true });
    mkdirSync(out, { recursive: true });
    mkdirSync(lib, { recursive: true });
    const s = makeStore(live);
    writeFileSync(join(live, "canvas.db"), "");
    await expect(takeFullBackup({
      db: join(live, "stash.db"), canvas: join(live, "canvas.db"), store: join(live, "store"), library: lib, out,
    })).rejects.toThrow(/library\.json/i);

    const badBackup = join(dir, "bad-backup");
    mkdirSync(join(badBackup, "store"), { recursive: true });
    writeFileSync(join(badBackup, "manifest.json"), JSON.stringify({
      version: 1, createdAt: "2027-01-01T00:00:00.000Z", files: [], store: "store", db: "stash.db", canvas: "canvas.db",
    }));
    expect(() => readFullBackup(badBackup)).toThrow();
    expect(s.listBoards()).toEqual([]);
    expect(readFileSync(join(badBackup, "manifest.json"), "utf8")).toContain("version");

    // Staged DB + staged store validation after tidy() rejects a marker mutated mid-copy.
    const cdb = new DatabaseSync(join(live, "canvas.db"));
    try {
      cdb.exec("PRAGMA journal_mode=WAL; CREATE TABLE doc_updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, workspace_id TEXT, canvas_id TEXT, subdoc_guid TEXT, data BLOB, created_at INTEGER);");
    } finally { cdb.close(); }
    await expect(takeFullBackup(
      { db: join(live, "stash.db"), canvas: join(live, "canvas.db"), store: join(live, "store"), library: null, out },
      {
        at: (phase: string) => {
          if (phase === "databases") {
            writeFileSync(join(live, "store/workspaces/.stash-store-layout"), "mutated-during-copy");
          }
        },
      },
    )).rejects.toThrow(/layout marker is missing or different/i);
  });
});
