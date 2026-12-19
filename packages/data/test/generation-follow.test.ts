import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { AgentStore, Store, checkSyncGrant, ensurePersonalOwner, mintSyncGrant, openIdentityStore, recoverJobsBeforeServing, recoverOutstandingGeneration, runInTransaction } from "../src";
import { GENERATION_APPROVAL_VERSION, verifyGenerationApprovalSchema } from "../src/generation-approval";
import { applyGenerationFollowSchema, GENERATION_FOLLOW_VERSION, verifyGenerationFollowSchema } from "../src/generation-follow";
import { copyDbFiles, dirManifest, fixtureStore, hex32, makeJob } from "./fixture-store";

const cli = fileURLToPath(new URL("../../../tools/workspaces/migrate.mjs", import.meta.url));

it("adds generation-follow table and receipt without changing existing jobs", () => {
  const identity = openIdentityStore(":memory:"), db = identity.db;
  try {
    const agent = new AgentStore(new Store(ensurePersonalOwner(identity), db));
    const job = agent.putJob(makeJob({ id: `g_${hex32("1")}`, itemId: `u_${hex32("1")}`, status: "in_progress" }));
    db.exec("DROP TABLE generation_follow");
    db.prepare("DELETE FROM schema_migrations WHERE version=?").run(GENERATION_FOLLOW_VERSION);
    const before = db.prepare("SELECT * FROM generation_jobs").all();
    expect(() => agent.requireGenerationFollow()).toThrow();
    runInTransaction(db, () => applyGenerationFollowSchema(db)); verifyGenerationFollowSchema(db);
    runInTransaction(db, () => applyGenerationFollowSchema(db));
    const ctx = { boardId: null, state: null, origin: "server" as const, sourceRights: [] };
    agent.putFollowContext(job.id, ctx);
    expect([db.prepare("SELECT * FROM generation_jobs").all(), agent.getJob(job.id), agent.getFollowContext(job.id), db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(GENERATION_FOLLOW_VERSION)?.n, db.prepare("PRAGMA foreign_key_check").all()])
      .toEqual([before, job, ctx, 1, []]);
  } finally { db.close(); }
});

it.each(["wal", "wal-uncheckpointed"])("F4: %s dry-run and verify preserve the frozen byte set", async (journal) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "follow-migrate-")), data = join(dir, "candidate"), temp = join(dir, "staging");
  mkdirSync(data); mkdirSync(temp);
  const seed = join(dir, "seed.db"), path = join(data, "stash.db"), identity = openIdentityStore(":memory:");
  const writeWal = (src: string, sql: string) => {
    const w = new DatabaseSync(src);
    try { w.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${sql}`); if (journal === "wal-uncheckpointed") copyDbFiles(src, data); } finally { w.close(); }
    if (journal === "wal") copyFileSync(src, path);
  };
  try {
    ensurePersonalOwner(identity); await backup(identity.db, seed);
    writeWal(seed, `DROP TABLE generation_follow; DELETE FROM schema_migrations WHERE version='${GENERATION_FOLLOW_VERSION}';`);
    const mtimes = () => [data, ...readdirSync(data).sort().map((n) => join(data, n))].map((f) => statSync(f).mtimeMs);
    const run = (flag: string) => {
      const r = spawnSync(process.execPath, [cli, "--phase", "generation-follow", "--data", data, flag, "--receipt", join(dir, flag.slice(2) + ".json")], { encoding: "utf8", env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp } });
      expect(r.status, r.stderr).toBe(0); return JSON.parse(r.stdout);
    };
    const checkRO = (flag: string, status: string) => {
      utimesSync(data, 1, 1); const b = dirManifest(data), t = mtimes();
      expect([run(flag).status, dirManifest(data), readdirSync(temp)]).toEqual([status, b, []]);
      expect.soft(mtimes(), flag).toEqual(t);
    };
    const before = dirManifest(data); checkRO("--dry-run", "dry-run");
    expect(run("--apply")).toMatchObject({ status: "applied", inputFiles: before });
    const verifySeed = join(dir, "verify-seed.db"); copyFileSync(path, verifySeed); writeWal(verifySeed, "PRAGMA user_version=123;");
    const after = dirManifest(data); checkRO("--verify", "verified");
    expect([run("--apply").status, dirManifest(data)]).toEqual(["already-applied", after]);
  } finally { identity.db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 20000);

it.each([false, true])("restores the original DB and finalizes the failed receipt (cleanup error: %s)", async (cleanupError) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "follow-rollback-")), data = join(dir, "candidate"), path = join(data, "stash.db");
  const receipt = join(dir, "apply.json"), preload = join(dir, "fault.mjs"), observed = join(dir, "swap.json"), identity = openIdentityStore(":memory:");
  try {
    mkdirSync(data);
    identity.db.exec(`DROP TABLE generation_follow; DELETE FROM schema_migrations WHERE version='${GENERATION_FOLLOW_VERSION}';`);
    await backup(identity.db, path);
    const original = readFileSync(path);
    writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { dirname } from "node:path";
      const { openSync, fsyncSync, renameSync, rmSync } = fs; const files = new Map(), synced = new Set(); let stage;
      fs.openSync = (f, ...a) => { const fd = openSync(f, ...a); files.set(fd, f); return fd; };
      fs.fsyncSync = (fd) => { synced.add(files.get(fd)); return fsyncSync(fd); };
      fs.renameSync = (s, d) => {
        if (d === ${JSON.stringify(path)} && dirname(s).endsWith("/source")) { stage = dirname(dirname(s)); fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ fileSynced: synced.has(s), dirSynced: synced.has(dirname(s)), status: JSON.parse(fs.readFileSync(${JSON.stringify(receipt)}, "utf8")).status })); }
        if (d === ${JSON.stringify(receipt)} && JSON.parse(fs.readFileSync(s, "utf8")).status === "applied") throw Error("simulated final receipt failure");
        return renameSync(s, d);
      };
      fs.rmSync = (f, ...a) => { if (${cleanupError} && f === stage) throw Error("simulated staging cleanup failure"); return rmSync(f, ...a); };
      syncBuiltinESMExports();`);
    const r = spawnSync(process.execPath, ["--import", preload, cli, "--phase", "generation-follow", "--data", data, "--apply", "--receipt", receipt], { encoding: "utf8" });
    expect([r.status, readFileSync(path)]).toEqual([1, original]);
    expect.soft(r.stderr).toContain("migration failed: simulated final receipt failure");
    expect.soft(JSON.parse(readFileSync(observed, "utf8"))).toEqual({ fileSynced: true, dirSynced: true, status: "swapping" });
    expect.soft(JSON.parse(readFileSync(receipt, "utf8")).status).toBe("failed");
    if (!cleanupError) expect(readdirSync(data)).toEqual(["stash.db"]);
  } finally { identity.db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 20000);

it("generation-approval migration preserves legacy approval and verifies/reapplies idempotently", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "stash-approval-migration-")), path = join(dir, "stash.db"), identity = openIdentityStore(":memory:");
  try {
    const agent = new AgentStore(new Store(ensurePersonalOwner(identity), identity.db));
    const job = agent.putJob(makeJob({ id: `g_${hex32("1")}`, itemId: `u_${hex32("1")}`, approvalKey: `a_${hex32("1")}`, status: "success" }));
    identity.db.exec(`DROP INDEX generation_jobs_approval; DELETE FROM schema_migrations WHERE version='${GENERATION_APPROVAL_VERSION}';`);
    await backup(identity.db, path);
    const run = (flag: string, status: string) => {
      const r = spawnSync(process.execPath, [cli, "--data", dir, "--phase", "generation-approval", flag], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0); expect(JSON.parse(r.stdout)).toMatchObject({ phase: "generation-approval", status });
    };
    const before = readFileSync(path); run("--dry-run", "dry-run"); expect(readFileSync(path)).toEqual(before);
    run("--apply", "applied"); const applied = readFileSync(path); run("--verify", "verified"); run("--apply", "already-applied");
    expect(readFileSync(path)).toEqual(applied);
    const db = new DatabaseSync(path, { readOnly: true });
    try { verifyGenerationApprovalSchema(db); expect(JSON.parse(String(db.prepare("SELECT json FROM generation_jobs WHERE id=?").get(job.id)?.json))).toEqual(job); } finally { db.close(); }
  } finally { identity.db.close(); rmSync(dir, { recursive: true, force: true }); }
}, 20000);

it("recovers accepted/readable jobs while revoking job-grant authority and skipping corrupt rows", () => {
  const identity = openIdentityStore(":memory:");
  try {
    const scope = ensurePersonalOwner(identity), store = new Store(scope, identity.db), agent = new AgentStore(store);
    store.registerCanvas("one", "One");
    const now = new Date().toISOString(), id = `g_${hex32("a")}`;
    agent.putJob(makeJob({ id, status: "in_progress", canvasId: "one", providerJobId: "mock:accepted:1:1:ok", createdAt: now, updatedAt: now }));
    agent.recordSpend(id, "mock", 1, now.slice(0, 10));
    const grant = mintSyncGrant(identity, { ...scope, canvasId: "one", sessionId: null, jobId: id, purpose: "job" }, "google")!;
    expect(checkSyncGrant(identity, grant.token, "google")).not.toBeNull();
    recoverJobsBeforeServing(identity);
    expect(agent.getJob(id)).toMatchObject({ status: "failure", outcome: "unknown" });
    expect([identity.db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(id)?.credits, checkSyncGrant(identity, grant.token, "google", false)]).toEqual([1, null]);
  } finally { identity.db.close(); }

  const s = fixtureStore(":memory:"), { workspaceId, userId } = s.scope, good = `g_${hex32("a")}`, bad2 = `g_${hex32("c")}`;
  const ins = (id: string, status: string, json: string) => s.db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?,?,?)").run(workspaceId, userId, id, status, `u_${hex32("e")}`, null, json, "2026-12-08", "2026-12-08");
  ins(`g_${hex32("b")}`, "in_progress", "{not json"); ins(bad2, "initiated", JSON.stringify({ id: bad2, status: "initiated" }));
  ins(good, "in_progress", JSON.stringify(makeJob({ id: good, status: "in_progress", itemId: `u_${hex32("e")}` })));
  s.db.prepare("INSERT INTO generation_spend VALUES (?,?,?,?,?,?,?)").run(workspaceId, userId, bad2, "2026-12-08", "mock", 1, "2026-12-08");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const st = (id: string) => (s.db.prepare("SELECT status FROM generation_jobs WHERE id=?").get(id) as { status: string }).status;
  expect([recoverOutstandingGeneration(s as never).map((r) => r.job.id), st(good), st(bad2), st(`g_${hex32("b")}`), s.db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(bad2), warn.mock.calls])
    .toEqual([[good], "failure", "initiated", "in_progress", { credits: 1 }, [["generation recovery skipped 2 unreadable open job row(s)"]]]);
  warn.mockRestore(); s.close();
});
