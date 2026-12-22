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
  ASSISTANT_LEDGER_TABLES, ASSISTANT_LEDGER_VERSION, Store, applyAssistantLedgerSchema, assistantBoardCreator, assistantLedgerState,
  buildUserItem, ensurePersonalOwner, forgetAssistantBoard, openIdentityStore, quotaUsed, recordAssistantBoard, returnQuota, takeQuota,
  verifyAssistantLedgerSchema,
} from "../src/index";
import { fixtureStore } from "./fixture-store";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const DROP = ASSISTANT_LEDGER_TABLES.map((t) => `DROP TABLE ${t};`).join(" ") + ` DELETE FROM schema_migrations WHERE version='${ASSISTANT_LEDGER_VERSION}';`;
const receipts = (db: DatabaseSync) => db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(ASSISTANT_LEDGER_VERSION)?.n;

describe("assistant-ledger schema (in the main store)", () => {
  it("is applied on fresh stores with its receipt and verifies", () => {
    const s = fixtureStore();
    try {
      verifyAssistantLedgerSchema(s.db);
      expect([assistantLedgerState(s.db), receipts(s.db)]).toEqual(["full", 1]);
    } finally { s.db.close(); }
  });

  it("an existing store without it gets it on first use, once, and applying again is a no-op", () => {
    const s = fixtureStore();
    try {
      s.db.exec(DROP);
      expect(assistantLedgerState(s.db)).toBe("none");
      expect(quotaUsed(s, "c1", "boards")).toBe(0);
      expect([assistantLedgerState(s.db), receipts(s.db)]).toEqual(["full", 1]);
      applyAssistantLedgerSchema(s.db);
      expect(receipts(s.db)).toBe(1);
    } finally { s.db.close(); }
  });

  it("first use inside a transaction that rolls back leaves no half state: the next use creates the tables again", () => {
    const s = fixtureStore();
    try {
      s.db.exec(DROP);
      expect(() => s.transaction(() => { takeQuota(s, "c1", "boards", 10); throw new Error("later step failed"); })).toThrow("later step failed");
      expect(assistantLedgerState(s.db)).toBe("none");
      expect(quotaUsed(s, "c1", "boards")).toBe(0);
      expect(assistantLedgerState(s.db)).toBe("full");
    } finally { s.db.close(); }
  });

  it("refuses a same-named table that differs", () => {
    const s = fixtureStore();
    try {
      s.db.exec(`${DROP} CREATE TABLE assistant_quota (x)`);
      expect(assistantLedgerState(s.db)).toBe("partial");
      expect(() => applyAssistantLedgerSchema(s.db)).toThrow(/differs/);
    } finally { s.db.close(); }
  });

  it("quotas are per day and refunds go to the reservation's day", () => {
    const s = fixtureStore(), late = new Date("2026-12-21T23:59:59.900Z");
    try {
      expect(takeQuota(s, "c1", "previews", 3, 3, late)).toBe(true);
      expect(takeQuota(s, "c1", "previews", 3, 1, late)).toBe(false);
      returnQuota(s, "c1", "previews", 2, late);
      expect([quotaUsed(s, "c1", "previews", "2026-12-21"), quotaUsed(s, "c1", "previews", "2026-12-22")]).toEqual([1, 0]);
    } finally { s.db.close(); }
  });

  it("a creator record names one board row: a re-created board with the same id is not the same board", () => {
    const s = fixtureStore();
    try {
      recordAssistantBoard(s, "b1", "2026-12-21T10:00:00.000Z", "c1");
      expect([assistantBoardCreator(s, "b1", "2026-12-21T10:00:00.000Z"), assistantBoardCreator(s, "b1", "2026-12-21T11:00:00.000Z")]).toEqual(["c1", null]);
      forgetAssistantBoard(s, "b1", "2026-12-21T10:00:00.000Z");
      expect(assistantBoardCreator(s, "b1", "2026-12-21T10:00:00.000Z")).toBeNull();
    } finally { s.db.close(); }
  });

  it("ledger writes join the caller's transaction and roll back with it", () => {
    const s = fixtureStore();
    try {
      expect(() => s.transaction(() => {
        takeQuota(s, "c1", "boards", 10);
        const b = s.createBoard({ title: "Half" });
        recordAssistantBoard(s, b.id, b.createdAt!, "c1");
        throw new Error("later step failed");
      })).toThrow("later step failed");
      expect([quotaUsed(s, "c1", "boards"), s.listBoards().length, s.db.prepare("SELECT count(*) n FROM assistant_boards").get()?.n]).toEqual([0, 0, 0]);
    } finally { s.db.close(); }
  });
});

// The release before the ledger moved into the store has no idea these tables exist. Run its own store code against a
// database that has them: it must open, write, delete and undo as before, and leave the ledger rows untouched.
describe("old-release compatibility", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ledger-old-")));
  afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  // The previous release is the parent of the commit that added the ledger; without that history (a shallow or exported
  // checkout) the test skips.
  const added = git("log", "-1", "--format=%H", "--diff-filter=A", "--", "packages/data/src/assistant-ledger.ts").stdout.trim();
  const old = added ? `${added}^` : "HEAD";
  const hasOld = git("cat-file", "-e", `${old}:packages/data/src/store.ts`).status === 0 && git("cat-file", "-e", `${old}:packages/data/src/assistant-ledger.ts`).status !== 0;

  it.skipIf(!hasOld)("the previous release's store opens, writes, deletes and undoes on a database with the ledger", async () => {
    // The old source lives beside the package so its bare imports (@stash/schema, zod) resolve the same way.
    const oldRoot = join(repo, "packages", "data", `.old-release-${process.pid}`);
    try {
      const tar = spawnSync("sh", ["-c", `git -C "${repo}" archive "${old}" packages/data/src | tar -x -C "${dir}" && mkdir -p "${oldRoot}" && cp -R "${dir}/packages/data/src" "${oldRoot}/src"`]);
      expect(tar.status).toBe(0);
      const path = join(dir, "stash.db");
      vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
      // This release: a fresh store with the ledger, a quota taken and a board's creator noted.
      const fresh = openIdentityStore(path), now = new Store(ensurePersonalOwner(fresh), fresh.db);
      const kept = now.createBoard({ title: "Made by an assistant" });
      takeQuota(now, "c1", "boards", 10); recordAssistantBoard(now, kept.id, kept.createdAt!, "c1");
      const ledgerRows = (db: DatabaseSync) => JSON.stringify(ASSISTANT_LEDGER_TABLES.map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
      const before = ledgerRows(fresh.db);
      fresh.db.close();

      const OldData = await import(/* @vite-ignore */ join(oldRoot, "src", "index.ts"));
      expect([typeof OldData.openIdentityStore, OldData.applyAssistantLedgerSchema]).toEqual(["function", undefined]);
      const identity = OldData.openIdentityStore(path), s = new OldData.Store(OldData.ensurePersonalOwner(identity), identity.db);
      const a = s.putItem(OldData.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "old a" })));
      const made = OldData.createItemWithChange(s, OldData.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "old b" })));
      s.deleteItem(a.id);
      OldData.revertAgentChange(s, made.change);
      const other = s.createBoard({ title: "old board" }); expect(s.deleteBoard(other.id)).toBe(true);
      const del = OldData.deleteBoardWithChange(s, kept.id); OldData.revertAgentChange(s, del.change);
      expect(s.listBoards().map((b: { id: string }) => b.id)).toContain(kept.id);
      identity.db.close();

      const back = new DatabaseSync(path);
      verifyAssistantLedgerSchema(back);
      expect(back.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(back.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(ledgerRows(back)).toBe(before);
      back.close();
      // Back on this release: the quota and the creator record read as before.
      const reopened = openIdentityStore(path), again = new Store(ensurePersonalOwner(reopened), reopened.db);
      try {
        expect([quotaUsed(again, "c1", "boards"), assistantBoardCreator(again, kept.id, kept.createdAt!)]).toEqual([1, "c1"]);
        again.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "new" })));
      } finally { reopened.db.close(); }
    } finally { rmSync(oldRoot, { recursive: true, force: true }); }
  });
});
