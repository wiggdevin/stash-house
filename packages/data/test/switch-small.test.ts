import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openIdentityStore } from "../src/store";
import { GENERATION_FOLLOW_VERSION } from "../src/generation-follow";
import { GENERATION_APPROVAL_VERSION } from "../src/generation-approval";
import { ASSISTANT_LEDGER_VERSION } from "../src/assistant-ledger";
import { ITEM_INSIGHTS_VERSION } from "../src/item-insights";
import { INSPIRATION_VERSION } from "../src/inspiration-schema";
import { sha256File } from "./fixture-store";
// @ts-expect-error plain ESM tool without types
import * as core from "../../../tools/switch/core.mjs";
// @ts-expect-error plain ESM tool without types
import { testConfig } from "../../../tools/switch/test-config.mjs";

const migrate = join(fileURLToPath(new URL("../../../", import.meta.url)), "tools/workspaces/migrate.mjs");
let work: string, seed: string;
const deps = { log: () => {}, stopWaitMs: 0 }, ok = (stdout = "") => ({ status: 0, signal: null, error: null, stdout, stderr: "" });

function freshCase(name: string) {
  const cfg = core.checkConfig(testConfig(join(work, name)));
  mkdirSync(join(work, name, "data"), { recursive: true }); mkdirSync(cfg.backupRoot, { recursive: true });
  copyFileSync(seed, cfg.db);
  return cfg;
}

function fakeCase(name: string, withSeed = false) {
  const base = join(work, name);
  const rel = (w: string) => { const d = join(base, "rel", w); mkdirSync(join(d, "apps/web/.next"), { recursive: true }); writeFileSync(join(d, "apps/web/.next/BUILD_ID"), "x"); return d; };
  const cfg = core.checkConfig(testConfig(base, { oldRelease: rel("old"), newRelease: rel("new") }));
  for (const d of [join(base, "data"), join(base, "agents"), cfg.backupRoot]) mkdirSync(d, { recursive: true });
  for (const [plist, label] of [[cfg.webPlist, cfg.webLabel], [cfg.syncPlist, cfg.syncLabel]])
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>WorkingDirectory</key><string>/tmp</string></dict></plist>\n`);
  if (withSeed) copyFileSync(seed, cfg.db);
  return cfg;
}

async function withServers<T>(cfg: { webPort: number; syncPort: number }, onReq: (q: IncomingMessage, s: ServerResponse) => void, fn: () => Promise<T>): Promise<T> {
  const web = createHttpServer(onReq).listen(cfg.webPort, "127.0.0.1"), sync = createServer().listen(cfg.syncPort, "127.0.0.1");
  await Promise.all([new Promise((d) => web.once("listening", d)), new Promise((d) => sync.once("listening", d))]);
  try { return await fn(); } finally { web.closeAllConnections(); await Promise.all([new Promise((d) => web.close(d)), new Promise((d) => sync.close(d))]); }
}

function makeLaunchctlMock(cfg: any, init: string[], hooks: { onBootstrap?: (plist: string, wd: string) => any; onBootout?: (label: string) => void } = {}) {
  const loaded = new Set<string>(init), boots: string[] = [], calls: string[][] = [], real = core.defaultDeps().run;
  const run = (cmd: string, args: string[], opts: unknown) => {
    if (cmd === "launchctl") {
      calls.push(args);
      if (args[0] === "bootstrap") {
        const wd = real("plutil", ["-extract", "WorkingDirectory", "raw", args[2]!], opts).stdout.trim();
        boots.push(wd);
        const custom = hooks.onBootstrap?.(args[2]!, wd);
        if (custom) return custom;
        loaded.add(args[2] === cfg.webPlist ? cfg.webLabel : cfg.syncLabel);
        return ok();
      }
      if (args[0] === "bootout") { const label = String(args[1]).split("/").pop()!; hooks.onBootout?.(label); loaded.delete(label); return ok(); }
      if (args[0] === "list") return loaded.has(String(args[1])) ? ok() : { ...ok(), status: 113, stderr: `Could not find service "${args[1]}" in domain` };
    }
    return cmd === "lsof" ? { ...ok(), status: 1 } : real(cmd, args, opts);
  };
  return { loaded, boots, calls, run };
}

// The seed is a store from before the generation, insights and inspiration phases: drop what a fresh store now creates.
const INSIGHT_DROP = "DROP TRIGGER items_insights_cleanup; DROP TABLE item_insights; DROP TABLE item_field_marks; DROP TABLE item_insights_revision; DROP TABLE smart_boards; DROP TABLE smart_board_picks; DROP TABLE inbox_dismissals; DROP TABLE board_deletions; DROP TABLE assistant_quota; DROP TABLE assistant_boards;";

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "switch-small-"))); seed = join(work, "seed.db");
  vi.stubEnv("HOME", work);
  vi.stubEnv("STASH_STORE_MEDIA", join(work, "store"));
  const store = openIdentityStore(seed);
  store.db.exec(`DROP INDEX generation_jobs_approval; DROP TABLE generation_follow; ${INSIGHT_DROP} DROP TABLE inspiration_collections; DELETE FROM schema_migrations WHERE version IN ('${GENERATION_FOLLOW_VERSION}','${GENERATION_APPROVAL_VERSION}','${ITEM_INSIGHTS_VERSION}','${ASSISTANT_LEDGER_VERSION}','${INSPIRATION_VERSION}'); PRAGMA wal_checkpoint(TRUNCATE);`);
  store.db.close();
  for (const s of ["-wal", "-shm"]) rmSync(seed + s, { force: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});

describe("checks 3, 4 & 5: config guard, file checks & stop proof", { timeout: 60000 }, () => {
  it("enforces disjoint live/test configs, rejects mixed/copied/missing/extra keys, and keeps dangling links", () => {
    const live = core.liveValues(), test = testConfig(join(work, "guard")), liveSet = new Set(core.KEYS.map((k: string) => String(live[k])));
    for (const k of core.KEYS) expect(liveSet.has(String(test[k])), k).toBe(false);
    expect([core.checkConfig(test).mode, core.checkConfig(live).mode]).toEqual(["test", "live"]);
    for (const k of core.KEYS) expect(() => core.checkConfig({ ...test, [k]: live[k] }), k).toThrow(/mixed config/);
    expect(() => core.checkConfig({ ...live, db: test.db })).toThrow(/mixed config/);
    expect(() => core.checkConfig({ ...test, db: join(dirname(live.db), "other.db") })).toThrow(/inside a live folder/);
    const { db: _db, ...missing } = test;
    expect(() => core.checkConfig(missing)).toThrow(/config.db is required/);
    expect(() => core.checkConfig({ ...test, extra: 1 })).toThrow(/not a config key/);
    expect(() => core.proveStopped(test, deps)).toThrow(/unchecked config/);
    const checked = core.checkConfig(testConfig(join(work, "guard3"))), copy = { ...checked };
    expect([Object.isFrozen(checked), core.checkConfig(copy).mode]).toEqual([true, "test"]);
    expect(() => core.checkConfig({ ...checked, webPort: live.webPort })).toThrow(/mixed config/);
    expect(() => core.proveStopped(copy, deps)).toThrow(/unchecked config/);
    const base = join(work, "dangling"), missingRel = join(base, "gone-release");
    expect(testConfig(base, { oldRelease: missingRel, newRelease: missingRel }).oldRelease).toBe(testConfig(base, { oldRelease: missingRel, newRelease: missingRel }).oldRelease);
  });

  it.each([
    ["missing main", (db: string) => rmSync(db), /missing/],
    ["symlink", (db: string, d: string) => { copyFileSync(db, join(d, "real.db")); rmSync(db); symlinkSync(join(d, "real.db"), db); }, /symlink/],
    ["hard-linked main", (db: string, d: string) => linkSync(db, join(d, "twin.db")), /2 links/],
    ["hard-linked -wal", (db: string, d: string) => { writeFileSync(db + "-wal", ""); linkSync(db + "-wal", join(d, "twin-wal")); }, /-wal has 2 links/],
    ["hard-linked -shm", (db: string, d: string) => { writeFileSync(db + "-shm", ""); linkSync(db + "-shm", join(d, "twin-shm")); }, /-shm has 2 links/],
    ["unexpected -journal", (db: string) => writeFileSync(db + "-journal", ""), /-journal exists/],
  ])("file check refuses %s without touching bytes", (name, setup, why) => {
    const slug = "files-" + name.replaceAll(" ", "-"), cfg = freshCase(slug), dir = join(work, slug, "data");
    setup(cfg.db, dir);
    const snap = () => Object.fromEntries(readdirSync(dir).map((f) => [f, existsSync(join(dir, f)) ? sha256File(join(dir, f)) : null])), before = snap();
    expect(() => core.fileChecks(cfg.db)).toThrow(why);
    expect(() => core.applyPhase(cfg, "follow", deps)).toThrow(why);
    expect(snap()).toEqual(before);
  });

  it("refuses stop proof when DB is held, port listens, or lsof errors", async () => {
    const cfg = freshCase("holder");
    const child = spawn(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(cfg.db)});d.prepare("select 1").get();console.log("open");setInterval(()=>{},1000)`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((done) => child.stdout!.once("data", done));
      const proof = core.proveStopped(cfg, deps);
      expect([proof.stopped, new RegExp(`database held by .*${child.pid}`).test(proof.reasons.join(" "))]).toEqual([false, true]);
      expect(() => core.applyPhase(cfg, "follow", deps)).toThrow(/not proven stopped/);
    } finally { child.kill(); }

    const pCfg = freshCase("port"), srv = createServer().listen(pCfg.webPort, "127.0.0.1");
    await new Promise((d) => srv.once("listening", d));
    try {
      const proof = core.proveStopped(pCfg, deps);
      expect([proof.stopped, proof.reasons.join(" ")]).toEqual([false, expect.stringMatching(/port 6020 listened by/)]);
    } finally { await new Promise((d) => srv.close(d)); }

    const lCfg = freshCase("lsof"), real = core.defaultDeps().run;
    // Wait for the host to observe the closed test listener before injecting lsof errors.
    // Each probe must independently prove that both ports and the database are free.
    await expect.poll(() => core.proveStopped(lCfg, deps), { timeout: 5000, interval: 100 })
      .toEqual({ stopped: true, reasons: [] });
    for (const fake of [
      { status: 1, signal: null, error: null, stdout: "", stderr: "lsof: WARNING: can't stat() apfs" },
      { status: null, signal: "SIGTERM", error: new Error("ETIMEDOUT"), stdout: "", stderr: "" },
      { status: 2, signal: null, error: null, stdout: "", stderr: "" },
    ]) {
      const run = (cmd: string, args: string[]) => (cmd === "lsof" ? fake : real(cmd, args));
      expect(core.proveStopped(lCfg, { ...deps, run }).stopped).toBe(false);
      expect(() => core.applyPhase(lCfg, "follow", { ...deps, run })).toThrow(/not proven stopped/);
    }
  });
});

describe("checks 6, 7 & 9: backup, phase parity & failure handling", { timeout: 60000 }, () => {
  it("backs up uncheckpointed WAL rows and rejects truncated backups", async () => {
    const cfg = freshCase("wal");
    spawnSync(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(cfg.db)});d.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_only(x TEXT); INSERT INTO wal_only VALUES ('a'),('b'),('c')");process.kill(process.pid,"SIGKILL");`]);
    expect(readFileSync(cfg.db + "-wal").length).toBeGreaterThan(0);
    copyFileSync(cfg.db, join(work, "mainonly.db"));
    const plain = new DatabaseSync(join(work, "mainonly.db"), { readOnly: true });
    expect(plain.prepare("SELECT 1 FROM sqlite_schema WHERE name='wal_only'").get()).toBeUndefined(); plain.close();
    const saved = await core.takeBackup(cfg, deps), copy = new DatabaseSync(saved.copy, { readOnly: true });
    expect(copy.prepare("SELECT group_concat(x) v FROM wal_only").get()!.v).toBe("a,b,c"); copy.close();
    const src = new DatabaseSync(cfg.db, { readOnly: true }), expected = core.contentDigest(src); src.close();
    expect(core.verifyBackup(saved.copy, expected).tables).toBeGreaterThan(0);
    truncateSync(saved.copy, Math.floor(readFileSync(saved.copy).length / 2));
    expect(() => core.verifyBackup(saved.copy, expected)).toThrow(/backup verify/);
  });

  it("matches migrate.mjs schema/receipts/rows, enforces phase order, and handles close/tx faults", () => {
    const a = freshCase("staged"), b = freshCase("inplace");
    for (const phase of ["generation-follow", "generation-approval", "item-insights", "inspiration"])
      expect(spawnSync(process.execPath, [migrate, "--phase", phase, "--data", join(work, "staged", "data"), "--apply"], { encoding: "utf8" }).status).toBe(0);
    expect([core.applyPhase(b, "follow", deps).state, core.applyPhase(b, "approval", deps).state]).toEqual(["follow", "both"]);
    expect(core.applyPhase(b, "insights", deps)).toMatchObject({ status: "applied", state: "both", insights: "full", inspiration: "none" });
    expect(core.applyPhase(b, "inspiration", deps)).toMatchObject({ status: "applied", state: "both", insights: "full", inspiration: "full" });
    const read = (db: string) => {
      const d = new DatabaseSync(db, { readOnly: true });
      try { return { schema: d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(), receipts: d.prepare("SELECT version, receipt_digest, owner_email FROM schema_migrations ORDER BY version").all(), rows: core.contentDigest(d).rows }; } finally { d.close(); }
    };
    const staged = read(a.db), inplace = read(b.db), { schema_migrations: _1, ...restA } = staged.rows, { schema_migrations: _2, ...restB } = inplace.rows;
    expect([inplace.schema, inplace.receipts, restB, core.applyPhase(b, "follow", deps).status, core.applyPhase(b, "approval", deps).status, core.applyPhase(b, "insights", deps).status, core.applyPhase(b, "inspiration", deps).status])
      .toEqual([staged.schema, staged.receipts, restA, "already-applied", "already-applied", "already-applied", "already-applied"]);
    expect(() => core.applyPhase(freshCase("ins-order"), "insights", deps)).toThrow(/requires generation-follow-v1/);

    const ord = freshCase("order"), beforeOrd = sha256File(ord.db);
    expect(() => core.applyPhase(ord, "approval", deps)).toThrow(/requires generation-follow-v1/);
    expect(sha256File(ord.db)).toBe(beforeOrd);
    expect(core.applyPhase(freshCase("close"), "follow", { ...deps, closeDb: (db: DatabaseSync) => { db.close(); throw new Error("injected close"); } }))
      .toMatchObject({ phase: "follow", status: "applied", committed: true, closeError: "injected close", state: "follow" });

    const tx = freshCase("intx");
    expect(() => core.applyPhase(tx, "follow", { ...deps, at: (n: string) => { if (n === "in-follow-tx") throw new Error("killed"); } })).toThrow(/killed/);
    const d = new DatabaseSync(tx.db, { readOnly: true });
    expect(core.phaseState(d)).toBe("none"); d.close();

    // A half-made insights schema (one object, no receipt) is partial: status holds and nothing is applied over it.
    const half = freshCase("ins-partial");
    for (const ph of ["follow", "approval"] as const) core.applyPhase(half, ph, deps);
    const w = new DatabaseSync(half.db); w.exec("CREATE TABLE item_insights (x)"); w.close();
    const r = new DatabaseSync(half.db, { readOnly: true });
    expect([core.phaseState(r), core.insightsState(r)]).toEqual(["both", "partial"]); r.close();
    expect(() => core.applyPhase(half, "insights", deps)).toThrow(/item-insights/);

    // A different table of the same name is never written over.
    const other = freshCase("insp-partial"), ow = new DatabaseSync(other.db); ow.exec("CREATE TABLE Inspiration_Collections (x)"); ow.close();
    expect(() => core.applyPhase(other, "inspiration", deps)).toThrow(/exists and differs/);
  });
});

describe("status, baseline probe, rollback & hold flows", { timeout: 60000 }, () => {
  it("reports STOPPED (20), refuses failing baseline without touching DB, and returns 64 on unknown command", async () => {
    expect(await core.status(freshCase("status-stopped"), { ...deps, probeTries: 1, sleep: async () => {} })).toMatchObject({ outcome: "STOPPED", exit: 20, phases: "none" });
    const half = freshCase("status-ins-partial"), hw = new DatabaseSync(half.db); hw.exec("CREATE TABLE item_field_marks (x)"); hw.close();
    expect(await core.status(half, { ...deps, probeTries: 1, sleep: async () => {} })).toMatchObject({ outcome: "HOLD", exit: 30, why: "partial schema object", insights: "partial" });
    const other = freshCase("status-insp-partial"), ow = new DatabaseSync(other.db); ow.exec("CREATE TABLE inspiration_collections (x)"); ow.close();
    expect(await core.status(other, { ...deps, probeTries: 1, sleep: async () => {} })).toMatchObject({ outcome: "HOLD", exit: 30, why: "partial schema object", inspiration: "partial" });
    expect(Object.values(core.OUTCOMES).map((o: any) => o.exit)).toEqual([0, 10, 20, 30]);

    const bCfg = freshCase("baseline"), snap = () => readdirSync(join(work, "baseline", "data")).map((f) => `${f}:${sha256File(join(work, "baseline", "data", f))}`);
    const before = snap(), calls: string[][] = [], real = core.defaultDeps().run;
    const run = (cmd: string, args: string[], opts: unknown) => { calls.push([cmd, ...args]); return real(cmd, args, opts); };
    await withServers(bCfg, (_q, s) => { s.writeHead(303, { location: "/auth/sign-in" }); s.end(); }, async () => {
      expect(await core.main(bCfg, ["switch"], { ...deps, run, baselineTries: 2, sleep: async () => {} })).toBe(core.REFUSED_EXIT);
      expect(calls.filter((c) => (c[0] === "launchctl" && c[1] === "bootout") || c[0] === "lsof" || c[0] === "plutil")).toEqual([]);
    });
    expect([snap(), readdirSync(bCfg.backupRoot)]).toEqual([before, []]);

    const uCfg = fakeCase("usage");
    for (const argv of [["stauts"], []]) {
      const lines: any[] = [];
      expect(await core.main(uCfg, argv, { ...deps, run: () => { throw new Error("unexpected"); }, log: (l: unknown) => lines.push(l) })).toBe(64);
      expect([/HOLD|call the owner/.test(JSON.stringify(lines)), /usage: status \| switch \| start-old/.test(JSON.stringify(lines))]).toEqual([false, true]);
    }
  });

  it.each(["new", "old"] as const)("status holds (30) when %s jobs lack main DB file and passes once present", async (which) => {
    const cfg = fakeCase("files-" + which);
    const run = (cmd: string, args: string[]) => {
      if (cmd === "launchctl" && args[0] === "list") return ok();
      if (cmd === "lsof" && args.some((a) => a.startsWith("-iTCP"))) return ok("4242\n");
      if (cmd === "lsof" && args.includes("cwd")) return ok(`p4242\nn${realpathSync(cfg[which + "Release"])}/apps/web\n`);
      if (cmd === "plutil" && args[0] === "-extract") return ok(cfg[which + "Release"] + "\n");
      throw new Error(`unexpected ${cmd}`);
    };
    await withServers(cfg, (_q, s) => { s.writeHead(200); s.end("ok"); }, async () => {
      const d = { ...deps, run, probeTries: 2, sleep: async () => {} };
      expect(await core.status(cfg, d)).toMatchObject({ outcome: "HOLD", exit: 30, why: expect.stringMatching(/missing/) });
      for (const f of [cfg.db, cfg.db + "-wal", cfg.db + "-shm"]) writeFileSync(f, "");
      expect(await core.status(cfg, d)).toMatchObject(which === "new" ? { outcome: "SWITCHED", exit: 0 } : { outcome: "NOT_SWITCHED", exit: 10 });
    });
  });

  it("starts the old release again when the inspiration step fails", async () => {
    const cfg = fakeCase("insp-fails", true), mock = makeLaunchctlMock(cfg, [cfg.webLabel, cfg.syncLabel]);
    const at = (name: string) => { if (name === "in-inspiration-tx") throw new Error("disk full"); };
    await withServers(cfg, (_q, res) => { res.writeHead(200); res.end("ok"); }, async () => {
      const result = await core.runSwitch(cfg, { ...deps, at, run: mock.run, probeTries: 2, baselineTries: 2, probeGapMs: 0 });
      expect(result).toMatchObject({ result: "old", reason: "inspiration step failed" });
    });
    expect(mock.boots).toEqual([cfg.oldRelease, cfg.oldRelease]);
    const db = new DatabaseSync(cfg.db, { readOnly: true });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='inspiration_collections'").get()).toBeUndefined(); db.close();
  });

  it("rehearses a switch and rollback with a disposable database and simulated service jobs", async () => {
    const cfg = fakeCase("rehearsal", true);
    const mock = makeLaunchctlMock(cfg, [cfg.webLabel, cfg.syncLabel]);
    const options = { ...deps, run: mock.run, probeTries: 2, baselineTries: 2, probeGapMs: 0 };
    await withServers(cfg, (_q, res) => { res.writeHead(200); res.end("ok"); }, async () => {
      const result = await core.runSwitch(cfg, options);
      expect(result.result).toBe("new");
      expect(existsSync(result.backup)).toBe(true);
      expect(result.steps.find((s: { step: string }) => s.step === "inspiration")).toMatchObject({ status: "applied", inspiration: "full" });
      expect(await core.startOld(cfg, options)).toMatchObject({ release: "old", probe: { ok: true } });
    });
    expect(mock.boots).toEqual([cfg.newRelease, cfg.newRelease, cfg.oldRelease, cfg.oldRelease]);
    const db = new DatabaseSync(cfg.db, { readOnly: true });
    try {
      expect(core.integrityProblems(db)).toEqual([]);
      expect([core.phaseState(db), core.insightsState(db)]).toEqual(["both", "full"]);
    } finally { db.close(); }
  });

  it("start-old tears down on bootstrap failure (20) and holds (30) on -journal without booting old", async () => {
    const c1 = fakeCase("failed-start", true), m1 = makeLaunchctlMock(c1, [], { onBootstrap: (p) => (p === c1.syncPlist ? undefined : { ...ok(), status: 5, stderr: "Bootstrap failed: 5" }) }), l1: any[] = [];
    expect(await core.main(c1, ["start-old"], { ...deps, run: m1.run, log: (l: unknown) => l1.push(l), bootstrapTries: 2, bootstrapGapMs: 0, sleep: async () => {} })).toBe(20);
    expect([m1.loaded.size, core.jobState(c1.webLabel, { run: m1.run }), core.jobState(c1.syncLabel, { run: m1.run }), l1.at(-1)])
      .toEqual([0, "absent", "absent", expect.objectContaining({ outcome: "STOPPED", nothingRunning: true, error: expect.stringMatching(/nothing running/) })]);

    const c2 = fakeCase("start-old-journal", true); writeFileSync(c2.db + "-journal", "");
    const m2 = makeLaunchctlMock(c2, [c2.webLabel, c2.syncLabel]), l2: any[] = [];
    expect(await core.main(c2, ["start-old"], { ...deps, run: m2.run, log: (l: unknown) => l2.push(l), sleep: async () => {} })).toBe(30);
    expect([l2.at(-1), m2.boots.length, m2.loaded.size]).toEqual([expect.objectContaining({ hold: true, error: expect.stringMatching(/journal/) }), 0, 0]);
  });

  it.each([
    ["bootstrap fails with -journal", "on-bootstrap-fail", 30, false], ["probe fails + -journal on bootout", "on-new-bootout", 30, false],
    ["probe fails + -journal on start", "on-new-start", 30, false], ["probe fails + clean files rolls back to old", "none", 10, true],
  ] as const)("switch: %s (%s) -> exit %i", async (_label, mode, wantExit, wantOld) => {
    const cfg = fakeCase("sw-" + mode, true);
    let serving: "old" | "new" = "old", webBoots = 0;
    const mock = makeLaunchctlMock(cfg, [cfg.webLabel, cfg.syncLabel], {
      onBootstrap: (plist, wd) => {
        if (mode === "on-bootstrap-fail" && plist === cfg.webPlist && ++webBoots === 1) { writeFileSync(cfg.db + "-journal", ""); return { ...ok(), status: 5, stderr: "Bootstrap failed: 5" }; }
        if (plist === cfg.webPlist) serving = wd === cfg.newRelease ? "new" : "old";
        if (mode === "on-new-start" && serving === "new") writeFileSync(cfg.db + "-journal", "");
      },
      onBootout: (label) => { if (mode === "on-new-bootout" && serving === "new" && label === cfg.webLabel && mock.loaded.has(label)) writeFileSync(cfg.db + "-journal", ""); },
    });
    const lines: any[] = [];
    await withServers(cfg, (_q, s) => { s.writeHead(serving === "new" ? 500 : 200); s.end("x"); }, async () => {
      expect(await core.main(cfg, ["switch"], { ...deps, run: mock.run, log: (l: unknown) => lines.push(l), bootstrapTries: 1, probeTries: 2, baselineTries: 2, probeGapMs: 0, sleep: async () => {} })).toBe(wantExit);
    });
    if (wantOld) expect([mock.boots.slice(-2), [...mock.loaded].sort()]).toEqual([[cfg.oldRelease, cfg.oldRelease], [cfg.syncLabel, cfg.webLabel].sort()]);
    else expect([lines.at(-1), mock.loaded.size, mock.boots.includes(cfg.oldRelease)]).toEqual([expect.objectContaining({ hold: true, error: expect.stringMatching(/journal/) }), 0, false]);
  });
});
