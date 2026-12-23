import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ensurePersonalOwner, RESTYLE_VERSION, openIdentityStore, Store, verifyRestyleSchema } from "../src/index";

const cli = fileURLToPath(new URL("../../../tools/workspaces/migrate.mjs", import.meta.url));
const row = (id: string, updatedAt = "2026-12-23T00:00:00.000Z") => ({ id, createdAt: updatedAt, updatedAt, body: JSON.stringify({ id }) });
const noReceipt = `DELETE FROM schema_migrations WHERE version='${RESTYLE_VERSION}';`;

/** A synthetic store file as an older release left it, and the CLI run against it. */
async function older(change: string, test: (path: string, run: (flag: string) => { code: number | null; status?: string; err: string }) => void) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "stash-restyle-migration-")), path = join(dir, "stash.db"), identity = openIdentityStore(":memory:");
  try {
    const store = new Store(ensurePersonalOwner(identity), identity.db);
    store.registerCanvas("kept", "Kept");
    store.writeRestyleSet(row("rs_1"));
    identity.db.exec(change);
    await backup(identity.db, path);
    test(path, (flag) => {
      const r = spawnSync(process.execPath, [cli, "--data", dir, "--phase", "restyle", flag], { encoding: "utf8" });
      return { code: r.status, err: r.stderr, ...(r.status === 0 ? { status: JSON.parse(r.stdout).status } : {}) };
    });
  } finally { identity.db.close(); rmSync(dir, { recursive: true, force: true }); }
}
function reading<T>(path: string, fn: (db: DatabaseSync) => T): T { const db = new DatabaseSync(path, { readOnly: true }); try { return fn(db); } finally { db.close(); } }

it("adds the table to an older store, keeps its rows, and runs again without a change", () => older(`DROP TABLE restyle_sets; ${noReceipt}`, (path, run) => {
  const before = readFileSync(path);
  expect(run("--verify").code).toBe(1);
  expect(run("--dry-run").status).toBe("dry-run");
  expect(readFileSync(path)).toEqual(before);
  expect(run("--apply")).toMatchObject({ code: 0, status: "applied" });
  const applied = readFileSync(path);
  expect([run("--verify").status, run("--apply").status]).toEqual(["verified", "already-applied"]);
  expect(readFileSync(path)).toEqual(applied);
  reading(path, (db) => {
    verifyRestyleSchema(db);
    expect([db.prepare("SELECT title FROM canvases WHERE id='kept'").get()?.title, db.prepare("SELECT count(*) n FROM restyle_sets").get()?.n]).toEqual(["Kept", 0]);
  });
}), 30_000);

it("gives a store whose table has no receipt the receipt, keeping its sets", () => older(noReceipt, (path, run) => {
  expect(run("--apply").status).toBe("applied");
  reading(path, (db) => { verifyRestyleSchema(db); expect(db.prepare("SELECT id FROM restyle_sets").all().map((r) => r.id)).toEqual(["rs_1"]); });
}), 30_000);

it("refuses a table of that name with another shape, and leaves the file alone", () => older(`DROP TABLE restyle_sets; CREATE TABLE restyle_sets (x TEXT); ${noReceipt}`, (path, run) => {
  const before = readFileSync(path), r = run("--apply");
  expect([r.code, r.err]).toEqual([1, expect.stringContaining("exists and differs")]);
  expect(readFileSync(path)).toEqual(before);
}), 30_000);

it("opens an older store and says the table is missing", () => {
  const identity = openIdentityStore(":memory:"), store = new Store(ensurePersonalOwner(identity), identity.db);
  try {
    expect(store.hasRestyle()).toBe(true);
    identity.db.exec(`DROP TABLE restyle_sets; ${noReceipt}`);
    expect(store.hasRestyle()).toBe(false);
  } finally { identity.db.close(); }
});

it("keeps a set to the workspace and person who made it", () => {
  const identity = openIdentityStore(":memory:"), owner = ensurePersonalOwner(identity), mine = new Store(owner, identity.db);
  try {
    identity.db.prepare("INSERT INTO users(id,created_at) VALUES ('usr_other',0)").run();
    identity.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,'usr_other','member',0,0)").run(owner.workspaceId);
    const other = new Store({ ...owner, userId: "usr_other" }, identity.db);
    mine.writeRestyleSet(row("rs_1"));
    expect([other.readRestyleSet("rs_1"), other.listRestyleSets(9), other.deleteRestyleSet("rs_1")]).toEqual([null, [], false]);
    expect(() => other.writeRestyleSet(row("rs_1"))).toThrow();
    expect([mine.listRestyleSets(9).length, mine.deleteRestyleSet("rs_1"), mine.readRestyleSet("rs_1")]).toEqual([1, true, null]);
  } finally { identity.db.close(); }
});
