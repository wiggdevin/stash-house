import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  ITEM_INSIGHTS_VERSION, LIBRARY_INSIGHT_SCOPE, applyItemInsightsSchema, buildUserItem, claimInsight, countInsights, createItemWithChange,
  enqueueInsight, heartbeatInsight, itemInsightsState, markFieldsCleared, openIdentityStore, publishInsight, readFieldMarks,
  readInsightRevision, readInsightRow, releaseInsight, revertAgentChange, runInTransaction, verifyItemInsightsSchema,
  Store, createSmartBoard, deleteBoardsWithUndo, dismissInboxItems, ensurePersonalOwner, listUnfiledItemIds, readSmartBoard, readSmartPicks, setSmartPick,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const DROP = "DROP TRIGGER items_insights_cleanup; DROP TABLE item_insights; DROP TABLE item_field_marks; DROP TABLE item_insights_revision; DROP TABLE smart_boards; DROP TABLE smart_board_picks; DROP TABLE inbox_dismissals; DROP TABLE board_deletions;";
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title })));
const PIXELS = { width: 4, height: 3, palette: [{ hex: "e8552a", weight: 1 }], descriptor: [0.1, 0.2], dhash: "0".repeat(16) };

describe("item-insights schema", () => {
  it("is applied on fresh stores with its receipt and verifies", () => {
    const s = fixtureStore();
    try {
      verifyItemInsightsSchema(s.db);
      expect([itemInsightsState(s.db), readInsightRevision(s.db)]).toEqual(["full", 0]);
      expect(s.db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(ITEM_INSIGHTS_VERSION)?.n).toBe(1);
    } finally { s.db.close(); }
  });

  it("adds to an existing store without touching its rows, idempotently; refuses a differing object", () => {
    const s = fixtureStore();
    try {
      userItem(s, "kept");
      s.db.exec(DROP); s.db.prepare("DELETE FROM schema_migrations WHERE version=?").run(ITEM_INSIGHTS_VERSION);
      expect(itemInsightsState(s.db)).toBe("none");
      const before = s.db.prepare("SELECT * FROM items").all();
      runInTransaction(s.db, () => applyItemInsightsSchema(s.db));
      runInTransaction(s.db, () => applyItemInsightsSchema(s.db));
      expect([s.db.prepare("SELECT * FROM items").all(), itemInsightsState(s.db), s.db.prepare("PRAGMA foreign_key_check").all()]).toEqual([before, "full", []]);
      s.db.exec("DROP TRIGGER items_insights_cleanup; CREATE TRIGGER items_insights_cleanup AFTER DELETE ON items BEGIN SELECT 1; END;");
      expect(itemInsightsState(s.db)).toBe("partial");
      expect(() => runInTransaction(s.db, () => applyItemInsightsSchema(s.db))).toThrow(/differs/);
    } finally { s.db.close(); }
  });

  it("drops insight rows for every delete path (deleteItem, undo's raw delete) and keeps the owner's field marks for undo", () => {
    const s = fixtureStore(), ws = s.scope.workspaceId;
    try {
      const a = userItem(s, "a"), made = createItemWithChange(s, buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "b" })));
      for (const id of [a.id, made.item.id]) { enqueueInsight(s.db, ws, id, "m1", 1); markFieldsCleared(s.db, ws, id, ["tags"]); }
      enqueueInsight(s.db, LIBRARY_INSIGHT_SCOPE, a.id, "m1", 1);
      s.deleteItem(a.id);
      revertAgentChange(s, made.change);
      expect([readInsightRow(s.db, ws, a.id), readInsightRow(s.db, ws, made.item.id), readFieldMarks(s.db, ws).size]).toEqual([null, null, 2]);
      expect(readInsightRow(s.db, LIBRARY_INSIGHT_SCOPE, a.id)?.status).toBe("pending");
    } finally { s.db.close(); }
  });
});

describe("item-insights at open", () => {
  it("refuses a partially migrated database before anything is served; none and full open", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "insights-partial-")));
    vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
    try {
      const path = join(dir, "stash.db");
      openIdentityStore(path).db.close();
      const raw = new DatabaseSync(path);
      raw.exec("DROP TABLE smart_board_picks");
      expect(itemInsightsState(raw)).toBe("partial");
      raw.close();
      expect(() => openIdentityStore(path)).toThrow(/partially migrated stash\.db/);
      const fix = new DatabaseSync(path);
      fix.exec("DROP TRIGGER items_insights_cleanup; DROP TABLE item_insights; DROP TABLE item_field_marks; DROP TABLE item_insights_revision; DROP TABLE smart_boards; DROP TABLE inbox_dismissals; DROP TABLE board_deletions;");
      fix.prepare("DELETE FROM schema_migrations WHERE version=?").run(ITEM_INSIGHTS_VERSION);
      expect(itemInsightsState(fix)).toBe("none");
      fix.close();
      openIdentityStore(path).db.close(); // a release-before-insights database still opens
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("item-insights rows", () => {
  it("lease: one claimer, heartbeat, fenced publish, reset on new media, release", () => {
    const s = fixtureStore(), ws = s.scope.workspaceId;
    try {
      const id = userItem(s, "x").id;
      expect(enqueueInsight(s.db, ws, id, "m1", 1, 1000)).toBe(true);
      expect(enqueueInsight(s.db, ws, id, "m1", 1, 1000)).toBe(false);
      const l1 = claimInsight(s.db, 60_000, { now: 2000 })!;
      expect(claimInsight(s.db, 60_000, { now: 2001 })).toBeNull();
      expect(heartbeatInsight(s.db, l1, 60_000, 3000)).toBe(true);
      // Lease expired and taken by a second worker: the first one is fenced out.
      const l2 = claimInsight(s.db, 60_000, { now: 70_000 })!;
      expect([l2.token === l1.token, heartbeatInsight(s.db, l1, 60_000, 70_001), publishInsight(s.db, l1, { status: "ready", pixels: PIXELS })]).toEqual([false, false, false]);
      const rev = readInsightRevision(s.db);
      expect(publishInsight(s.db, l2, { status: "partial", pixels: PIXELS, embedding: [0.5, 0.25], nextAt: 5 })).toBe(true);
      const row = readInsightRow(s.db, ws, id)!;
      expect([row.status, row.pixels, Array.from(row.embedding!), readInsightRevision(s.db) > rev]).toEqual(["partial", PIXELS, [0.5, 0.25], true]);
      // New media resets the row; the old lease can never publish over it.
      const l3 = claimInsight(s.db, 60_000, { now: 80_000 })!;
      expect(enqueueInsight(s.db, ws, id, "m2", 1)).toBe(true);
      expect(publishInsight(s.db, l3, { status: "ready" })).toBe(false);
      expect(readInsightRow(s.db, ws, id)).toMatchObject({ status: "pending", mediaKey: "m2", pixels: null, attempts: 0 });
      const l4 = claimInsight(s.db, 60_000)!; releaseInsight(s.db, l4);
      expect(claimInsight(s.db, 60_000)?.itemId).toBe(id);
      expect(countInsights(s.db, ws)).toEqual({ pending: 1, ready: 0, partial: 0, failed: 0, unsupported: 0, total: 1 });
    } finally { s.db.close(); }
  });
});

// The release before this one has no idea insights exist. Run its own store code against a database the insights
// migration has touched: it must open, write, delete (the trigger then cleans up) and undo as before.
describe("old-release compatibility", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "insights-old-")));
  afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const added = git("log", "-1", "--format=%H", "--diff-filter=A", "--", "packages/data/src/item-insights.ts").stdout.trim();
  const old = added ? `${added}^` : "HEAD";
  const hasOld = git("cat-file", "-e", `${old}:packages/data/src/store.ts`).status === 0 && git("cat-file", "-e", `${old}:packages/data/src/item-insights.ts`).status !== 0;

  it.skipIf(!hasOld)("the previous release's store opens, writes, deletes and undoes on a migrated database, and leaves smart boards whole", async () => {
    // The old source lives beside the package so its bare imports (@stash/schema, zod) resolve the same way.
    const oldRoot = join(repo, "packages", "data", `.old-release-${process.pid}`);
    try {
      const tar = spawnSync("sh", ["-c", `git -C "${repo}" archive "${old}" packages/data/src | tar -x -C "${dir}" && mkdir -p "${oldRoot}" && cp -R "${dir}/packages/data/src" "${oldRoot}/src"`]);
      expect(tar.status).toBe(0);
      const path = join(dir, "stash.db");
      vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store")); // a fresh store lays out its media here, never in the shared one
      // This release: insights and smart boards applied, with a smart board, its picks, a dismissal and a recorded delete.
      const fresh = openIdentityStore(path), now = new Store(ensurePersonalOwner(fresh), fresh.db);
      const pinned = now.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "pinned" })));
      const smart = createSmartBoard(now, { title: "Smart" }, JSON.stringify({ q: "poster" }));
      setSmartPick(now, smart.id, pinned.id, "pin");
      const dropped = createSmartBoard(now, { title: "Dropped" }, JSON.stringify({ q: "a" })), reverted = createSmartBoard(now, { title: "Reverted" }, JSON.stringify({ q: "b" }));
      dismissInboxItems(now, [pinned.id]);
      const gone = now.createBoard({ title: "Gone" }), { undoId } = deleteBoardsWithUndo(now, [gone.id], null);
      const smartRows = (db: DatabaseSync) => JSON.stringify(["smart_boards", "smart_board_picks", "inbox_dismissals", "board_deletions"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
      const before = smartRows(fresh.db);
      fresh.db.close();
      const OldData = await import(/* @vite-ignore */ join(oldRoot, "src", "index.ts"));
      expect([typeof OldData.openIdentityStore, OldData.applyItemInsightsSchema]).toEqual(["function", undefined]);
      const identity = OldData.openIdentityStore(path), scope = OldData.ensurePersonalOwner(identity);
      const s = new OldData.Store(scope, identity.db);
      const a = s.putItem(OldData.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "old a" })));
      const made = OldData.createItemWithChange(s, OldData.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "old b" })));
      const ws = scope.workspaceId;
      for (const id of [a.id, made.item.id]) enqueueInsight(identity.db, ws, id, "m", 1);
      s.deleteItem(a.id);
      OldData.revertAgentChange(s, made.change);
      expect([identity.db.prepare("SELECT count(*) n FROM items").get().n, identity.db.prepare("SELECT count(*) n FROM item_insights").get().n]).toEqual([1, 0]);
      // The old release sees the smart board as an ordinary empty board: it lists, saves into it, and deletes others.
      expect(s.listBoards().map((b: { id: string }) => b.id)).toContain(smart.id);
      expect(s.listSaves(smart.id)).toEqual([]);
      s.addSaves(smart.id, [pinned.id]);
      const other = s.createBoard({ title: "old board" }); s.addSaves(other.id, [pinned.id]); expect(s.deleteBoard(other.id)).toBe(true);
      // It can delete a smart board as a board, and delete one through its typed change and put it back.
      expect(s.deleteBoard(dropped.id)).toBe(true);
      const del = OldData.deleteBoardWithChange(s, reverted.id); OldData.revertAgentChange(s, del.change);
      identity.db.close();
      const back = new DatabaseSync(path); verifyItemInsightsSchema(back);
      expect(back.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(back.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      back.close();
      // Back on this release: rule, pins, dismissal and the delete record are untouched; the old release's save stays
      // as a row and files the item (the web app shows it as pinned there).
      const reopened = openIdentityStore(path), again = new Store(ensurePersonalOwner(reopened), reopened.db);
      try {
        expect(smartRows(reopened.db)).toBe(before);
        expect([JSON.parse(readSmartBoard(again, smart.id)!.ruleJson), readSmartPicks(again, smart.id).map((p) => p.itemId), again.listSaves(smart.id).map((x) => x.itemId), listUnfiledItemIds(again, { dismissed: true })]).toEqual([{ q: "poster" }, [pinned.id], [pinned.id], []]);
        // The deleted one is gone as a board (its rule row stays unattached); the reverted one has its rule back.
        expect([readSmartBoard(again, dropped.id), again.getBoard(dropped.id), JSON.parse(readSmartBoard(again, reverted.id)!.ruleJson)]).toEqual([null, null, { q: "b" }]);
        expect(typeof undoId).toBe("string");
      } finally { reopened.db.close(); }
    } finally { rmSync(oldRoot, { recursive: true, force: true }); }
  });
});
