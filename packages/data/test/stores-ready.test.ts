import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canvasDbPath, getIdentityStore, storesReady } from "../src/index";
import { tempDirs } from "./fixture-store";

const temp = tempDirs();
let dir: string, db: string, canvas: string, marker: string;
beforeEach(() => {
  dir = temp.make("stores-ready-"); db = join(dir, "stash.db"); canvas = join(dir, "canvas.db"); marker = join(dir, "store/workspaces/.stash-store-layout");
  vi.stubEnv("STASH_DB", db); vi.stubEnv("STASH_CANVAS_DB", canvas); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); temp.clean(); });

const change = (path: string, sql: string) => { const d = new DatabaseSync(path); try { d.exec(sql); } finally { d.close(); } };
const drop = (path: string) => { for (const s of ["", "-wal", "-shm"]) rmSync(path + s, { force: true }); };
const JUNK = "not a database, but long enough to be read as one".repeat(100);
/** Without STASH_CANVAS_DB the path is <repo root>/data/canvas.db. `dir` stands in as the repo root, so the checkout's own data/ is never opened. */
const unsetCanvasDb = () => {
  writeFileSync(join(dir, "pnpm-workspace.yaml"), ""); vi.spyOn(process, "cwd").mockReturnValue(dir); vi.stubEnv("STASH_CANVAS_DB", undefined);
  expect(canvasDbPath()).toBe(join(dir, "data", "canvas.db"));
};

describe("storesReady", () => {
  it("is not ready without stores, and makes none", () => {
    expect(storesReady()).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  // Each case runs twice: on a server that already holds stash.db open, and on one that has not opened it yet.
  describe.each([["held open", true], ["not opened yet", false]])("stash.db %s", (_name, held) => {
    beforeEach(() => {
      const { db: handle } = getIdentityStore();
      if (held) return;
      handle.exec("PRAGMA wal_checkpoint(TRUNCATE)"); handle.close();
      (globalThis as unknown as Record<symbol, Map<string, unknown>>)[Symbol.for("stash.data.store")]!.delete(db);
    });

    it("is ready with both databases and the marker", () => { expect([storesReady(), storesReady()]).toEqual([true, true]); });
    it.each<[string, () => void]>([
      ["stash.db is missing", () => drop(db)],
      ["stash.db is not a database", () => { drop(db); writeFileSync(db, JUNK); }],
      ["stash.db is empty", () => { drop(db); writeFileSync(db, ""); }],
      ["stash.db has no store receipt", () => change(db, "DELETE FROM schema_migrations WHERE version='workspace-store-v1'")],
      ["stash.db has no canvas receipt", () => change(db, "DELETE FROM schema_migrations WHERE version='workspace-canvas-v1'")],
      ["canvas.db is missing", () => drop(canvas)],
      ["canvas.db is not a database", () => writeFileSync(canvas, JUNK)],
      ["STASH_CANVAS_DB names no database", () => vi.stubEnv("STASH_CANVAS_DB", join(dir, "elsewhere.db"))],
      ["STASH_CANVAS_DB is not set and the repo root has no data folder", unsetCanvasDb],
      ["canvas.db is from before workspaces", () => change(canvas, "DROP TABLE doc_updates; CREATE TABLE doc_updates (seq INTEGER PRIMARY KEY, name TEXT, data BLOB)")],
      ["the store marker is missing", () => rmSync(marker)],
      ["the store marker belongs to another store", () => writeFileSync(marker, "another-store")],
      ["the store folder is missing", () => rmSync(join(dir, "store"), { recursive: true })],
    ])("is not ready when %s", (_case, harm) => {
      harm();
      const there = () => [db, canvas, marker, dirname(marker), join(dir, "data")].map((p) => existsSync(p)), harmed = there();
      expect(storesReady()).toBe(false);
      expect(there()).toEqual(harmed);
    });
  });
});
