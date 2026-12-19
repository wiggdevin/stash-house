import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { IDENTITY_SCHEMA } from "../../../packages/data/src/auth-schema";
import { ensurePersonalOwnerRow } from "../../../packages/data/src/personal-owner";
import { STORE_PHASE_VERSION, TABLES_PHASE_VERSION, WORKSPACE_SCHEMA } from "../../../packages/data/src/workspace-schema";

afterEach(() => new Promise<void>((r) => setTimeout(r, 20)));
vi.setConfig({ testTimeout: 60_000 });

const dbNames = ["stash.db", "canvas.db"] as const;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sidecars = (dir: string) => readdirSync(dir, { encoding: "utf8", recursive: true }).filter((n) => /-(wal|shm)$/.test(n));
const execDb = (file: string, sql: string) => { const db = new DatabaseSync(file); try { db.exec(sql); } finally { db.close(); } };
const receiptOf = (f: Fix, label: string) => JSON.parse(readFileSync(join(f.root, label + ".json"), "utf8"));
const recordOf = (f: Fix) => JSON.parse(readFileSync(join(f.data, ".stash-canvas-migration.json"), "utf8"));

function fixture(wave: string, orphan = false, wal: "none" | "canvas" | "both" = "none") {
  const root = mkdtempSync(join(realpathSync(dirname(process.env.STASH_DB!)), "canvas-phase-" + wave + "-"));
  const data = join(root, "data"), before = join(root, "before"), tmp = join(root, "tmp");
  for (const dir of [data, before, tmp]) mkdirSync(dir, { recursive: true });
  const stash = new DatabaseSync(join(data, "stash.db"));
  if (wal === "both") stash.exec("PRAGMA journal_mode=WAL");
  stash.exec(IDENTITY_SCHEMA + WORKSPACE_SCHEMA);
  const owner = ensurePersonalOwnerRow(stash, 1);
  for (const v of [TABLES_PHASE_VERSION, STORE_PHASE_VERSION]) stash.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(v, "old", "old-digest", "owner@example.test");
  stash.prepare("INSERT INTO makes(workspace_id,created_by,id,canvas_id,frame_id,make_type,title,json,created_at,updated_at) VALUES ('personal',?,'make',?,'frame','site','Title','{}','old','old')").run(owner, orphan ? "missing" : "c1");
  stash.prepare("INSERT INTO make_versions VALUES ('personal',?,'make',1,'fixture','{}','old')").run(owner);
  stash.prepare("INSERT INTO render_jobs(workspace_id,requester_id,id,make_id,status,progress,created_at,updated_at) VALUES ('personal',?,'render','make','done',1,'old','old')").run(owner);
  stash.close();
  const canvas = new DatabaseSync(join(data, "canvas.db"));
  if (wal !== "none") canvas.exec("PRAGMA journal_mode=WAL");
  canvas.exec("CREATE TABLE doc_updates(seq INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,data BLOB NOT NULL,created_at INTEGER NOT NULL); CREATE INDEX doc_updates_name ON doc_updates(name,seq)");
  const doc = new Y.Doc(), sub = new Y.Doc();
  doc.getMap("meta").set("title", "Title " + wave); doc.getText("body").insert(0, "old");
  const first = Y.encodeStateAsUpdate(doc);
  doc.getText("body").delete(0, 3); doc.getText("body").insert(0, "new"); sub.getText("body").insert(0, "sub");
  const stmt = canvas.prepare("INSERT INTO doc_updates(seq,name,data,created_at) VALUES (?,?,?,?)");
  stmt.run(1, "project:c1", first, 10); stmt.run(7, "project:c1", Y.encodeStateAsUpdate(doc), 12); stmt.run(11, "project:c1:doc:abcdefgh", Y.encodeStateAsUpdate(sub), 15);
  canvas.close(); doc.destroy(); sub.destroy();
  for (const n of dbNames) copyFileSync(join(data, n), join(before, n));
  const hashes = () => dbNames.map((n) => sha(join(data, n)));
  const run = (mode: string, label: string, extra: string[] = []) =>
    spawnSync(process.execPath, [resolve("../../tools/workspaces/migrate.mjs"), "--phase", "canvas", "--data", data, mode, "--receipt", join(root, label + ".json"), ...extra], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp } });
  return { root, data, before, hashes, run };
}
type Fix = ReturnType<typeof fixture>;

const assertWalHeader = (f: Fix, wal: "canvas" | "both") => {
  expect(dbNames.map((n) => readFileSync(join(f.data, n)).subarray(18, 20).toString("hex"))).toEqual([wal === "both" ? "0202" : "0101", "0202"]);
  expect([sidecars(f.data), sidecars(f.before)]).toEqual([[], []]);
};
const assertLegacyHashes = (f: Fix, original: string[]) => {
  const rec = recordOf(f);
  expect.soft([dbNames.map((n) => sha(rec.backups[n])), dbNames.map((n) => sha(join(f.before, n)))]).toEqual([original, original]);
};
const FLOW = [["--dry-run", "dry", "dry-run"], ["--apply", "apply", "applied"], ["--verify", "verify", "verified"], ["--apply", "again", "already-applied"]] as const;

it.each(["33e0759", "be7652b"])("migrates synthetic %s with identical rows, verified receipt and no-op", (wave) => {
  const f = fixture(wave), original = f.hashes();
  for (const [mode, label, status] of FLOW) {
    const r = f.run(mode, label);
    expect(r.status, r.stderr).toBe(0);
    expect(receiptOf(f, label).status).toBe(status);
    if (label === "dry") expect(f.hashes()).toEqual(original);
  }
  const db = new DatabaseSync(join(f.data, "canvas.db"), { readOnly: true });
  expect(db.prepare("SELECT seq,name,created_at FROM doc_updates ORDER BY seq").all()).toEqual([
    { seq: 1, name: "workspace:personal:project:c1", created_at: 10 },
    { seq: 7, name: "workspace:personal:project:c1", created_at: 12 },
    { seq: 11, name: "workspace:personal:project:c1:doc:abcdefgh", created_at: 15 },
  ]);
  db.close();
});

it.each(["canvas", "both"] as const)("migrates checkpointed WAL input (%s) without leaving sidecars or changing legacy bytes", (wal) => {
  const f = fixture("wal-" + wal, false, wal), original = f.hashes();
  assertWalHeader(f, wal);
  let published: string[] | undefined;
  for (const [mode, label, status] of FLOW) {
    const r = f.run(mode, label, label === "verify" ? ["--before", f.before] : []);
    expect.soft(r.status, label + ": " + r.stderr).toBe(0);
    expect.soft([sidecars(f.data), sidecars(f.before)], label).toEqual([[], []]);
    if (r.status === 0) expect(receiptOf(f, label).status).toBe(status);
    if (label === "dry") expect([f.hashes(), dbNames.map((n) => sha(join(f.before, n))), readdirSync(f.data).sort()]).toEqual([original, original, [...dbNames].sort()]);
    else { assertLegacyHashes(f, original); if (label === "apply") published = f.hashes(); else expect.soft(f.hashes()).toEqual(published); }
  }
});

it.each(["before-swap", "between", "after-publish"] as const)("recovers publication interrupted at %s (including WAL mode)", (point) => {
  const wal = point === "before-swap" ? "none" : "both", f = fixture("int-" + point, false, wal), original = f.hashes();
  if (wal === "both") assertWalHeader(f, "both");
  expect(f.run("--apply", "interrupted", ["--interrupt-at", point]).status).toBe(75);
  if (wal === "both") { expect(sidecars(f.data)).toEqual([]); assertLegacyHashes(f, original); }
  let published: string[] | undefined;
  for (const [mode, label, extra] of [["--apply", "recovered", []], ["--verify", "verified", wal === "both" ? ["--before", f.before] : []], ["--apply", "again", []]] as const) {
    const r = f.run(mode, label, [...extra]);
    expect.soft(r.status, r.stderr).toBe(0);
    if (wal === "both") {
      expect.soft(sidecars(f.data), label).toEqual([]);
      if (label === "verified") expect.soft(sidecars(f.before)).toEqual([]);
      assertLegacyHashes(f, original);
      if (label === "recovered") published = f.hashes(); else if (label === "again") expect(f.hashes()).toEqual(published);
    }
  }
});

it.each(["published", "legacy"] as const)("refuses a nonempty WAL sidecar beside %s canvas.db without altering it", (target) => {
  const f = fixture(target + "-sidecar"), original = f.hashes();
  expect(f.run("--apply", "first").status).toBe(0);
  const src = target === "published" ? join(f.data, "canvas.db") : recordOf(f).backups["canvas.db"], copy = join(f.root, "wal-source.db");
  copyFileSync(src, copy);
  const db = new DatabaseSync(copy);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE doc_updates SET created_at=created_at+1;");
  const bytes = readFileSync(copy + "-wal"), wal = src + "-wal"; db.close();
  expect(bytes.length).toBeGreaterThan(32); writeFileSync(wal, bytes);
  const published = f.hashes();
  for (const mode of ["--verify", "--apply"]) {
    const r = f.run(mode, mode.slice(2));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(target === "published" ? "canvas.db has sidecars" : "unknown canvas migration artifacts");
    if (target === "legacy") expect(r.stderr).toContain(wal.split("/").at(-1));
    expect([readFileSync(wal), f.hashes()]).toEqual([bytes, published]);
    assertLegacyHashes(f, original);
  }
});

it("stops orphan make and orphan subdocument without touching either input", () => {
  const f1 = fixture("orphan", true), orig1 = f1.hashes();
  expect(f1.run("--apply", "orphan").status).not.toBe(0);
  expect([f1.hashes(), receiptOf(f1, "orphan").orphans.length]).toEqual([orig1, 1]);
  const f2 = fixture("orphan-subdoc");
  execDb(join(f2.data, "canvas.db"), "DELETE FROM doc_updates WHERE name='project:c1'");
  const orig2 = f2.hashes();
  expect(f2.run("--apply", "orphan-subdoc").status).not.toBe(0);
  expect(f2.hashes()).toEqual(orig2);
  expect(receiptOf(f2, "orphan-subdoc").orphans[0].subdoc).toContain(":doc:");
});

it("refuses open handles on either candidate database and rejects unmigrated DBs at runtime", async () => {
  const f = fixture("open-holder"), before = f.hashes();
  for (const name of dbNames) {
    const db = new DatabaseSync(join(f.data, name), { readOnly: true });
    try { const held = f.run("--apply", "held-" + name); expect(held.status).not.toBe(0); expect(held.stderr).toContain("stash.db and canvas.db"); expect(held.stderr).toContain(name); }
    finally { db.close(); }
    expect(f.hashes()).toEqual(before);
  }
  const { startSyncServer } = await import("../src/server"), { openIdentityStore } = await import("@stash/data");
  const old = new DatabaseSync(join(f.data, "stash.db"), { readOnly: true });
  try { await expect(startSyncServer({ identity: { db: old }, mode: "open", dbPath: join(f.data, "canvas.db"), port: 5540 })).rejects.toThrow(/unmigrated stash.db/); } finally { old.close(); }
  const fresh = openIdentityStore(":memory:");
  try { await expect(startSyncServer({ identity: fresh, mode: "open", dbPath: join(f.data, "canvas.db"), port: 5540 })).rejects.toThrow(/unmigrated canvas.db/); } finally { fresh.db.close(); }
});

it("reports already migrated after ordinary writes and WAL edits, and checks authority shape on re-apply", () => {
  const f = fixture("live-writes");
  expect(f.run("--apply", "first").status).toBe(0);
  execDb(join(f.data, "canvas.db"), "UPDATE doc_updates SET created_at=created_at+1");
  const changed = f.hashes(), again = f.run("--apply", "again");
  expect(again.status, again.stderr).toBe(0);
  expect([again.stdout.includes("already migrated"), JSON.parse(again.stdout).status, f.hashes()]).toEqual([true, "already-applied", changed]);
  expect(f.run("--verify", "verify").status).not.toBe(0);

  const f2 = fixture("published-wal"), original = f2.hashes();
  expect(f2.run("--apply", "first").status).toBe(0);
  execDb(join(f2.data, "stash.db"), "PRAGMA journal_mode=WAL; UPDATE canvases SET title='New title' WHERE id='c1'");
  expect([readFileSync(join(f2.data, "stash.db")).subarray(18, 20).toString("hex"), sidecars(f2.data)]).toEqual(["0202", []]);
  const changed2 = f2.hashes(), r2 = f2.run("--apply", "again");
  expect(r2.status, r2.stderr).toBe(0);
  expect([r2.stdout.includes("already migrated"), sidecars(f2.data), f2.hashes()]).toEqual([true, [], changed2]);
  assertLegacyHashes(f2, original);
  execDb(join(f2.data, "stash.db"), "DROP TRIGGER agent_runs_end");
  const badShape = f2.run("--apply", "old-shape");
  expect(badShape.status).not.toBe(0);
  expect(badShape.stderr).toContain("rebuild from frozen input");
});

it("reports manual restore paths on corrupted recovery, keeps --dry-run read-only after interrupt, and refuses receipt inside --before", () => {
  const f = fixture("restore");
  expect(f.run("--apply", "interrupted", ["--interrupt-at", "between"]).status).toBe(75);
  const rec = recordOf(f);
  execDb(join(f.data, "canvas.db"), "UPDATE doc_updates SET created_at=created_at+1");
  const changed = f.hashes(), r = f.run("--apply", "refusal");
  expect(r.status).not.toBe(0);
  for (const s of ["Manual restore", rec.stage, ".stash-canvas-migration.json", ...dbNames.flatMap((n) => [rec.backups[n], join(f.data, n)])]) expect(r.stderr).toContain(s);
  expect(f.hashes()).toEqual(changed);

  const f2 = fixture("dry-after-publish");
  expect(f2.run("--apply", "interrupted", ["--interrupt-at", "after-publish"]).status).toBe(75);
  const files = () => readdirSync(f2.data).sort(), beforeFiles = files(), hashes = f2.hashes();
  const dry = f2.run("--dry-run", "dry");
  expect([dry.status, receiptOf(f2, "dry").status, files(), f2.hashes()]).toEqual([0, "dry-run", beforeFiles, hashes]);
  const applied = f2.run("--apply", "recovered");
  expect([applied.status, receiptOf(f2, "recovered").status]).toEqual([0, "applied"]);

  const target = join(f2.before, "stash.db"), orig = sha(target);
  const bad = spawnSync(process.execPath, [resolve("../../tools/workspaces/migrate.mjs"), "--phase", "canvas", "--data", f2.data, "--verify", "--before", f2.before, "--receipt", target], { encoding: "utf8", env: { ...process.env, TMPDIR: join(f2.root, "tmp") } });
  expect(bad.status).not.toBe(0);
  expect(bad.stderr).toMatch(/receipt must be outside/);
  expect(sha(target)).toBe(orig);
});
