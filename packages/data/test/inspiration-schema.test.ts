import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fixtureMember, fixtureStore } from "./fixture-store";
import { ensurePersonalOwner, INSPIRATION_VERSION, openIdentityStore, Store, verifyInspirationSchema } from "../src/index";

const cli = fileURLToPath(new URL("../../../tools/workspaces/migrate.mjs", import.meta.url));
const row = (id: string, updatedAt = "2026-12-23T00:00:00.000Z") => ({ id, createdAt: updatedAt, updatedAt, body: JSON.stringify({ id }) });
const noReceipt = `DELETE FROM schema_migrations WHERE version='${INSPIRATION_VERSION}';`;

/** A synthetic store file as an older release left it, and the CLI run against it. */
async function older(change: string, test: (path: string, run: (flag: string) => { code: number | null; status?: string; err: string }) => void) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "stash-inspiration-migration-")), path = join(dir, "stash.db"), identity = openIdentityStore(":memory:");
  try {
    const store = new Store(ensurePersonalOwner(identity), identity.db);
    store.registerCanvas("kept", "Kept");
    store.writeInspiration(row("ic_1"));
    identity.db.exec(change);
    await backup(identity.db, path);
    test(path, (flag) => {
      const r = spawnSync(process.execPath, [cli, "--data", dir, "--phase", "inspiration", flag], { encoding: "utf8" });
      return { code: r.status, err: r.stderr, ...(r.status === 0 ? { status: JSON.parse(r.stdout).status } : {}) };
    });
  } finally { identity.db.close(); rmSync(dir, { recursive: true, force: true }); }
}
function reading<T>(path: string, fn: (db: DatabaseSync) => T): T { const db = new DatabaseSync(path, { readOnly: true }); try { return fn(db); } finally { db.close(); } }

it("adds the table to an older store, keeps its rows, and runs again without a change", () => older(`DROP TABLE inspiration_collections; ${noReceipt}`, (path, run) => {
  const before = readFileSync(path);
  expect(run("--verify").code).toBe(1);
  expect(run("--dry-run").status).toBe("dry-run");
  expect(readFileSync(path)).toEqual(before);
  expect(run("--apply")).toMatchObject({ code: 0, status: "applied" });
  const applied = readFileSync(path);
  expect([run("--verify").status, run("--apply").status]).toEqual(["verified", "already-applied"]);
  expect(readFileSync(path)).toEqual(applied);
  reading(path, (db) => {
    verifyInspirationSchema(db);
    expect([db.prepare("SELECT title FROM canvases WHERE id='kept'").get()?.title, db.prepare("SELECT count(*) n FROM inspiration_collections").get()?.n]).toEqual(["Kept", 0]);
  });
}), 30_000);

it("gives a store whose table has no receipt the receipt, keeping its collections", () => older(noReceipt, (path, run) => {
  expect(run("--apply").status).toBe("applied");
  reading(path, (db) => { verifyInspirationSchema(db); expect(db.prepare("SELECT id FROM inspiration_collections").all().map((r) => r.id)).toEqual(["ic_1"]); });
}), 30_000);

it("refuses a table of that name with another shape, and leaves the file alone", () => older(`DROP TABLE inspiration_collections; CREATE TABLE inspiration_collections (x TEXT); ${noReceipt}`, (path, run) => {
  const before = readFileSync(path), r = run("--apply");
  expect([r.code, r.err]).toEqual([1, expect.stringContaining("exists and differs")]);
  expect(readFileSync(path)).toEqual(before);
}), 30_000);

it("keeps one person's newest collections and the one just made, and nobody else's rows are touched", () => {
  const s = fixtureStore(), other = fixtureMember(s, "user_b"), day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
  try {
    for (let n = 1; n <= 5; n++) s.writeInspiration(row(`ic_${n}`, day(n)));
    other.writeInspiration(row("ic_other", day(1)));
    s.pruneInspiration(3, "ic_5");
    expect(s.listInspiration(9).map((b) => JSON.parse(b).id)).toEqual(["ic_5", "ic_4", "ic_3"]);
    s.writeInspiration(row("ic_0", day(3))); // the same moment as another, and last by id
    s.pruneInspiration(3, "ic_0");
    expect(s.listInspiration(9).map((b) => JSON.parse(b).id)).toEqual(["ic_5", "ic_4", "ic_0"]);
    expect(other.listInspiration(9)).toHaveLength(1);
  } finally { s.close(); }
});

it("opens an older store and says the table is missing", () => {
  const identity = openIdentityStore(":memory:"), store = new Store(ensurePersonalOwner(identity), identity.db);
  try {
    expect(store.hasInspiration()).toBe(true);
    identity.db.exec(`DROP TABLE inspiration_collections; ${noReceipt}`);
    expect(store.hasInspiration()).toBe(false);
  } finally { identity.db.close(); }
});
