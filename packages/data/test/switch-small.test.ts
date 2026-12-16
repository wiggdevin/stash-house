// Small live switch (docs/plans/2026-12-11-live-switch-small.md): checks 3, 4, 5, 6, 7 and 9 on disposable files.
// Real-process checks (1, 2, 8, 10, 11) run in tools/switch/rehearse.mjs with the test config only.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openIdentityStore } from "../src/store";
import { GENERATION_FOLLOW_VERSION } from "../src/generation-follow";
import { GENERATION_APPROVAL_VERSION } from "../src/generation-approval";
// @ts-expect-error plain ESM tool without types
import * as core from "../../../tools/switch/core.mjs";
// @ts-expect-error plain ESM tool without types
import { testConfig } from "../../../tools/switch/test-config.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const migrate = join(root, "tools/workspaces/migrate.mjs");
let work: string, seed: string;
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
// launchctl and lsof are real; labels and ports are the test ones and nothing of ours runs during unit tests.
const deps = { log: () => {}, stopWaitMs: 0 };

function freshCase(name: string) {
  const cfg = core.checkConfig(testConfig(join(work, name)));
  mkdirSync(join(work, name, "data"), { recursive: true });
  mkdirSync(cfg.backupRoot, { recursive: true });
  copyFileSync(seed, cfg.db);
  return cfg;
}

beforeAll(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "switch-small-")));
  // A current database with the two generation phases taken out = the old release's layout.
  seed = join(work, "seed.db");
  process.env.STASH_STORE_MEDIA = join(work, "store"); // the fresh store writes its layout marker here
  const store = openIdentityStore(seed);
  store.db.exec(`DROP INDEX generation_jobs_approval; DROP TABLE generation_follow;
    DELETE FROM schema_migrations WHERE version IN ('${GENERATION_FOLLOW_VERSION}','${GENERATION_APPROVAL_VERSION}');
    PRAGMA wal_checkpoint(TRUNCATE);`);
  store.db.close();
  for (const s of ["-wal", "-shm"]) rmSync(seed + s, { force: true });
});
afterAll(() => { rmSync(work, { recursive: true, force: true }); });

describe("check 3: config guard", () => {
  it("every test config value differs from every live value", () => {
    const live = core.liveValues();
    const test = testConfig(join(work ?? tmpdir(), "guard"));
    const liveSet = new Set(core.KEYS.map((k: string) => String(live[k])));
    for (const k of core.KEYS) expect(liveSet.has(String(test[k])), k).toBe(false);
    expect(core.checkConfig(test).mode).toBe("test");
    expect(core.checkConfig(live).mode).toBe("live");
  });
  it("refuses a config that mixes live and non-live values, and a missing key", () => {
    const live = core.liveValues();
    const test = testConfig(join(work, "guard2"));
    for (const k of core.KEYS) expect(() => core.checkConfig({ ...test, [k]: live[k] }), k).toThrow(/mixed config/);
    expect(() => core.checkConfig({ ...live, db: test.db })).toThrow(/mixed config/);
    expect(() => core.checkConfig({ ...test, db: "/Users/owner/projects/stash-house-v2/data/other.db" })).toThrow(/inside a live folder/);
    const { db: _db, ...missing } = test;
    expect(() => core.checkConfig(missing)).toThrow(/config.db is required/);
    expect(() => core.checkConfig({ ...test, extra: 1 })).toThrow(/not a config key/);
    expect(() => core.proveStopped(test, deps)).toThrow(/unchecked config/);
  });
  it("a copy of a checked config is checked again, never trusted (Astra WARN 1)", () => {
    const live = core.liveValues();
    const checkedTest = core.checkConfig(testConfig(join(work, "guard3")));
    expect(Object.isFrozen(checkedTest)).toBe(true);
    expect(() => core.checkConfig({ ...checkedTest, webPort: live.webPort })).toThrow(/mixed config/);
    const copy = { ...checkedTest };
    expect(() => core.proveStopped(copy, deps)).toThrow(/unchecked config/);
    const again = core.checkConfig(copy);
    expect(again).not.toBe(copy);
    expect(again.mode).toBe("test");
  });
});

describe("check 4: file checks refuse before any open", () => {
  const cases: [string, (db: string, dir: string) => void, RegExp][] = [
    ["missing main file", db => rmSync(db), /missing/],
    ["symlink", (db, dir) => { copyFileSync(db, join(dir, "real.db")); rmSync(db); symlinkSync(join(dir, "real.db"), db); }, /symlink/],
    ["hard-linked main", (db, dir) => linkSync(db, join(dir, "twin.db")), /2 links/],
    ["hard-linked -wal", (db, dir) => { writeFileSync(db + "-wal", ""); linkSync(db + "-wal", join(dir, "twin-wal")); }, /-wal has 2 links/],
    ["hard-linked -shm", (db, dir) => { writeFileSync(db + "-shm", ""); linkSync(db + "-shm", join(dir, "twin-shm")); }, /-shm has 2 links/],
    ["unexpected journal file", db => writeFileSync(db + "-journal", ""), /-journal exists/],
  ];
  for (const [name, setup, why] of cases) it(name, () => {
    const cfg = freshCase("files-" + name.replaceAll(" ", "-"));
    const dir = join(work, "files-" + name.replaceAll(" ", "-"), "data");
    setup(cfg.db, dir);
    const before = Object.fromEntries(readdirSync(dir).map(f => [f, existsSync(join(dir, f)) ? hash(join(dir, f)) : null]));
    expect(() => core.fileChecks(cfg.db)).toThrow(why);
    expect(() => core.applyPhase(cfg, "follow", deps)).toThrow(why);
    const after = Object.fromEntries(readdirSync(dir).map(f => [f, existsSync(join(dir, f)) ? hash(join(dir, f)) : null]));
    expect(after).toEqual(before); // bytes unchanged, no sidecar created
  });
});

describe("check 5: stop proof refuses", { timeout: 60000 }, () => {
  it("when a process holds the database", async () => {
    const cfg = freshCase("holder");
    const child = spawn(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(cfg.db)});d.prepare("select 1").get();console.log("open");setInterval(()=>{},1000)`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise(done => child.stdout!.once("data", done));
      const proof = core.proveStopped(cfg, deps);
      expect(proof.stopped).toBe(false);
      expect(proof.reasons.join(" ")).toMatch(new RegExp(`database held by .*${child.pid}`));
      expect(() => core.applyPhase(cfg, "follow", deps)).toThrow(/not proven stopped/);
    } finally { child.kill(); }
  });
  it("when a port listens", async () => {
    const cfg = freshCase("port");
    const server = createServer().listen(cfg.webPort, "127.0.0.1");
    await new Promise(done => server.once("listening", done));
    try {
      const proof = core.proveStopped(cfg, deps);
      expect(proof.stopped).toBe(false);
      expect(proof.reasons.join(" ")).toMatch(/port 6020 listened by/);
    } finally { await new Promise(done => server.close(done)); }
  });
  it("when lsof errors, times out or prints a diagnostic", () => {
    const cfg = freshCase("lsof");
    const real = core.defaultDeps().run;
    const fakes = [
      { status: 1, signal: null, error: null, stdout: "", stderr: "lsof: WARNING: can't stat() apfs file system" },
      { status: null, signal: "SIGTERM", error: new Error("spawnSync lsof ETIMEDOUT"), stdout: "", stderr: "" },
      { status: 2, signal: null, error: null, stdout: "", stderr: "" },
    ];
    expect(core.proveStopped(cfg, deps).stopped).toBe(true); // baseline: really stopped
    for (const fake of fakes) {
      const run = (cmd: string, args: string[]) => cmd === "lsof" ? fake : real(cmd, args);
      const proof = core.proveStopped(cfg, { ...deps, run });
      expect(proof.stopped).toBe(false);
      expect(proof.reasons.some((r: string) => /lsof/.test(r))).toBe(true);
      expect(() => core.applyPhase(cfg, "follow", { ...deps, run })).toThrow(/not proven stopped/);
    }
  });
});

describe("check 6: backup", { timeout: 60000 }, () => {
  it("passes when the source has rows only in the WAL, and the copy has them", async () => {
    const cfg = freshCase("wal");
    // A writer killed before checkpoint leaves rows only in -wal.
    const script = `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(cfg.db)});
      d.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_only(x TEXT); INSERT INTO wal_only VALUES ('a'),('b'),('c')");
      process.kill(process.pid,"SIGKILL");`;
    spawnSync(process.execPath, ["-e", script]);
    expect(readFileSync(cfg.db + "-wal").length).toBeGreaterThan(0);
    copyFileSync(cfg.db, join(work, "mainonly.db")); // the main file alone lacks the table
    const plain = new DatabaseSync(join(work, "mainonly.db"), { readOnly: true });
    expect(plain.prepare("SELECT 1 FROM sqlite_schema WHERE name='wal_only'").get()).toBeUndefined();
    plain.close();
    const saved = await core.takeBackup(cfg, deps);
    const copy = new DatabaseSync(saved.copy, { readOnly: true });
    expect(copy.prepare("SELECT group_concat(x) v FROM wal_only").get()!.v).toBe("a,b,c");
    copy.close();
  });
  it("fails on a truncated copy", async () => {
    const cfg = freshCase("trunc");
    const saved = await core.takeBackup(cfg, deps);
    const src = new DatabaseSync(cfg.db, { readOnly: true });
    const expected = core.contentDigest(src); src.close();
    expect(core.verifyBackup(saved.copy, expected).tables).toBeGreaterThan(0);
    truncateSync(saved.copy, Math.floor(readFileSync(saved.copy).length / 2));
    expect(() => core.verifyBackup(saved.copy, expected)).toThrow(/backup verify/);
  });
});

describe("check 7: phase result equals the staged path of migrate.mjs", { timeout: 60000 }, () => {
  it("same schema objects and same receipt rows", () => {
    const a = freshCase("staged"), b = freshCase("inplace");
    for (const phase of ["generation-follow", "generation-approval"]) {
      const r = spawnSync(process.execPath, [migrate, "--phase", phase, "--data", join(work, "staged", "data"), "--apply"], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
    }
    expect(core.applyPhase(b, "follow", deps).state).toBe("follow");
    expect(core.applyPhase(b, "approval", deps).state).toBe("both");
    const read = (db: string) => {
      const d = new DatabaseSync(db, { readOnly: true });
      try {
        return {
          schema: d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
          receipts: d.prepare("SELECT version, receipt_digest, owner_email FROM schema_migrations ORDER BY version").all(),
          rows: core.contentDigest(d).rows,
        };
      } finally { d.close(); }
    };
    const staged = read(a.db), inplace = read(b.db);
    expect(inplace.schema).toEqual(staged.schema);
    expect(inplace.receipts).toEqual(staged.receipts);
    // Row hashes differ only in schema_migrations.applied_at (a timestamp).
    const { schema_migrations: _s1, ...restA } = staged.rows, { schema_migrations: _s2, ...restB } = inplace.rows;
    expect(restB).toEqual(restA);
    // Idempotent: a second run applies nothing.
    expect(core.applyPhase(b, "follow", deps).status).toBe("already-applied");
    expect(core.applyPhase(b, "approval", deps).status).toBe("already-applied");
  });
  it("refuses approval before follow and writes nothing", () => {
    const cfg = freshCase("order");
    const before = hash(cfg.db);
    expect(() => core.applyPhase(cfg, "approval", deps)).toThrow(/requires generation-follow-v1/);
    expect(hash(cfg.db)).toBe(before);
  });
});

describe("check 9: close error after commit", () => {
  it("is reported as committed, read from the reopened database", () => {
    const cfg = freshCase("close");
    const closeDb = (db: DatabaseSync) => { db.close(); throw new Error("injected close error"); };
    const r = core.applyPhase(cfg, "follow", { ...deps, closeDb });
    expect(r).toMatchObject({ phase: "follow", status: "applied", committed: true, closeError: "injected close error", state: "follow" });
  });
  it("a kill inside the transaction leaves the phase absent", () => {
    const cfg = freshCase("intx");
    const at = (name: string) => { if (name === "in-follow-tx") throw new Error("killed"); };
    expect(() => core.applyPhase(cfg, "follow", { ...deps, at })).toThrow(/killed/);
    const d = new DatabaseSync(cfg.db, { readOnly: true });
    expect(core.phaseState(d)).toBe("none");
    d.close();
  });
});

describe("status outcomes and the baseline probe (lead decisions 1 and 2)", { timeout: 60000 }, () => {
  it("status on a stopped, healthy copy is STOPPED with exit 20", async () => {
    const cfg = freshCase("status-stopped");
    const s = await core.status(cfg, { ...deps, probeTries: 1, sleep: async () => {} });
    expect(s).toMatchObject({ outcome: "STOPPED", exit: 20, phases: "none" });
    const exits = Object.values(core.OUTCOMES).map((o: any) => o.exit);
    expect(new Set(exits).size).toBe(4);
    expect(exits).toEqual([0, 10, 20, 30]);
  });
  it("switch refuses when the running service fails the probes: no stop call, nothing opened", async () => {
    const cfg = freshCase("baseline");
    const before = readdirSync(join(work, "baseline", "data")).map(f => f + ":" + hash(join(work, "baseline", "data", f)));
    const web = (await import("node:http")).createServer((_q, s) => { s.writeHead(303, { location: "/auth/sign-in" }); s.end(); }).listen(cfg.webPort, "127.0.0.1");
    const sync = createServer().listen(cfg.syncPort, "127.0.0.1");
    await Promise.all([new Promise(d => web.once("listening", d)), new Promise(d => sync.once("listening", d))]);
    const calls: string[][] = [];
    const real = core.defaultDeps().run;
    const run = (cmd: string, args: string[], opts: unknown) => { calls.push([cmd, ...args]); return real(cmd, args, opts); };
    try {
      const exit = await core.main(cfg, ["switch"], { ...deps, run, baselineTries: 2, sleep: async () => {} });
      expect(exit).toBe(core.REFUSED_EXIT);
      expect(calls.filter(c => c[0] === "launchctl" && c[1] === "bootout")).toEqual([]);
      expect(calls.filter(c => c[0] === "lsof" || c[0] === "plutil")).toEqual([]);
    } finally {
      web.closeAllConnections(); await Promise.all([new Promise(d => web.close(d)), new Promise(d => sync.close(d))]);
    }
    const after = readdirSync(join(work, "baseline", "data")).map(f => f + ":" + hash(join(work, "baseline", "data", f)));
    expect(after).toEqual(before); // no open (no sidecars), bytes unchanged
    expect(readdirSync(cfg.backupRoot)).toEqual([]);
  });
});

// Fake releases under the test folder: nothing here reads or starts a real release.
function fakeCase(name: string) {
  const base = join(work, name);
  const rel = (w: string) => { const d = join(base, "rel", w); mkdirSync(join(d, "apps/web/.next"), { recursive: true }); writeFileSync(join(d, "apps/web/.next/BUILD_ID"), "x"); return d; };
  const cfg = core.checkConfig(testConfig(base, { oldRelease: rel("old"), newRelease: rel("new") }));
  mkdirSync(join(base, "data"), { recursive: true });
  mkdirSync(join(base, "agents"), { recursive: true });
  for (const [plist, label] of [[cfg.webPlist, cfg.webLabel], [cfg.syncPlist, cfg.syncLabel]]) writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>WorkingDirectory</key><string>/tmp</string></dict></plist>
`);
  return cfg;
}
const ok = (stdout = "") => ({ status: 0, signal: null, error: null, stdout, stderr: "" });

describe("Astra fix batch: file checks before a healthy status, no job left up after a failed start", { timeout: 60000 }, () => {
  for (const which of ["new", "old"]) it(`status with healthy ${which} jobs and the main database file missing is HOLD 30 (WARN 2)`, async () => {
    const cfg = fakeCase("files-" + which);
    const run = (cmd: string, args: string[]) => {
      if (cmd === "launchctl" && args[0] === "list") return ok();
      if (cmd === "lsof" && args.some(a => a.startsWith("-iTCP"))) return ok("4242\n");
      if (cmd === "lsof" && args.includes("cwd")) return ok(`p4242\nn${realpathSync(cfg[which + "Release"])}/apps/web\n`);
      if (cmd === "plutil" && args[0] === "-extract") return ok(cfg[which + "Release"] + "\n");
      throw new Error("unexpected call " + cmd + " " + args.join(" "));
    };
    const web = (await import("node:http")).createServer((_q, s) => { s.writeHead(200); s.end("ok"); }).listen(cfg.webPort, "127.0.0.1");
    const sync = createServer().listen(cfg.syncPort, "127.0.0.1");
    await Promise.all([new Promise(d => web.once("listening", d)), new Promise(d => sync.once("listening", d))]);
    // Two tries: the first may land on a pooled socket to the previous test's closed server.
    const d = { ...deps, run, probeTries: 2, sleep: async () => {} };
    try {
      expect(await core.status(cfg, d)).toMatchObject({ outcome: "HOLD", exit: 30, why: expect.stringMatching(/missing/) });
      // Same jobs with the file and its running-time -wal and -shm present: the healthy outcome.
      for (const f of [cfg.db, cfg.db + "-wal", cfg.db + "-shm"]) writeFileSync(f, "");
      expect(await core.status(cfg, d)).toMatchObject(which === "new" ? { outcome: "SWITCHED", exit: 0 } : { outcome: "NOT_SWITCHED", exit: 10 });
    } finally {
      web.closeAllConnections(); await Promise.all([new Promise(d => web.close(d)), new Promise(d => sync.close(d))]);
    }
  });

  it("start-old: sync starts, web bootstrap fails, both jobs end absent and the exit says nothing runs (WARN 3)", async () => {
    const cfg = fakeCase("failed-start");
    copyFileSync(seed, cfg.db);
    const loaded = new Set<string>();
    const calls: string[] = [];
    const real = core.defaultDeps().run;
    const run = (cmd: string, args: string[], opts: unknown) => {
      if (cmd === "launchctl") {
        calls.push(args.join(" "));
        if (args[0] === "bootstrap" && args[2] === cfg.syncPlist) { loaded.add(cfg.syncLabel); return ok(); }
        if (args[0] === "bootstrap") return { ...ok(), status: 5, stderr: "Bootstrap failed: 5" };
        if (args[0] === "bootout") { loaded.delete(String(args[1]).split("/").pop()!); return ok(); }
        if (args[0] === "list") return loaded.has(String(args[1])) ? ok() : { ...ok(), status: 113, stderr: `Could not find service "${args[1]}" in domain` };
      }
      if (cmd === "lsof") return { ...ok(), status: 1 };
      return real(cmd, args, opts); // plutil on the test plists
    };
    const lines: any[] = [];
    const exit = await core.main(cfg, ["start-old"], { ...deps, run, log: (l: unknown) => lines.push(l), bootstrapTries: 2, bootstrapGapMs: 0, sleep: async () => {} });
    expect(calls.some(c => c.startsWith("bootstrap") && c.endsWith(cfg.syncPlist))).toBe(true); // sync did start
    expect(loaded.size).toBe(0);
    expect(core.jobState(cfg.webLabel, { run })).toBe("absent");
    expect(core.jobState(cfg.syncLabel, { run })).toBe("absent");
    expect(exit).toBe(20);
    expect(lines.at(-1)).toMatchObject({ outcome: "STOPPED", nothingRunning: true, error: expect.stringMatching(/nothing running/) });
  });
});

describe("audit 2026-12-15 wave 3", { timeout: 60000 }, () => {
  it("switch: a new start that fails with a file check failing holds (30) and never boots the old release", async () => {
    const cfg = fakeCase("new-fails-files");
    copyFileSync(seed, cfg.db);
    mkdirSync(cfg.backupRoot, { recursive: true });
    const loaded = new Set<string>([cfg.webLabel, cfg.syncLabel]);
    const boots: string[] = [];
    let webBoots = 0;
    const real = core.defaultDeps().run;
    const run = (cmd: string, args: string[], opts: unknown) => {
      if (cmd === "launchctl") {
        if (args[0] === "bootstrap") {
          const wd = real("plutil", ["-extract", "WorkingDirectory", "raw", args[2]!], opts).stdout.trim();
          boots.push(wd);
          if (args[2] === cfg.webPlist && ++webBoots === 1) {
            writeFileSync(cfg.db + "-journal", ""); // what a crashed writer leaves: the file check after the bootout fails
            return { ...ok(), status: 5, stderr: "Bootstrap failed: 5" };
          }
          loaded.add(args[2] === cfg.webPlist ? cfg.webLabel : cfg.syncLabel);
          return ok();
        }
        if (args[0] === "bootout") { loaded.delete(String(args[1]).split("/").pop()!); return ok(); }
        if (args[0] === "list") return loaded.has(String(args[1])) ? ok() : { ...ok(), status: 113, stderr: "Could not find service" };
      }
      if (cmd === "lsof") return { ...ok(), status: 1 };
      return real(cmd, args, opts);
    };
    const web = (await import("node:http")).createServer((_q, s) => { s.writeHead(200); s.end("ok"); }).listen(cfg.webPort, "127.0.0.1");
    const sync = createServer().listen(cfg.syncPort, "127.0.0.1");
    await Promise.all([new Promise(d => web.once("listening", d)), new Promise(d => sync.once("listening", d))]);
    const lines: any[] = [];
    try {
      const exit = await core.main(cfg, ["switch"], { ...deps, run, log: (l: unknown) => lines.push(l), bootstrapTries: 1, probeTries: 2, baselineTries: 2, sleep: async () => {} });
      expect(exit).toBe(30);
      expect(lines.at(-1)).toMatchObject({ hold: true, error: expect.stringMatching(/journal/) });
      expect(boots.every(wd => wd === cfg.newRelease)).toBe(true); // the old release was never bootstrapped
      expect(loaded.size).toBe(0);
    } finally {
      web.closeAllConnections(); await Promise.all([new Promise(d => web.close(d)), new Promise(d => sync.close(d))]);
    }
  });

  // The new release bootstraps but fails its probes (its web answers 500). `journal` names when a -journal appears.
  async function probeFails(name: string, journal: "none" | "on-new-start" | "on-new-bootout") {
    const cfg = fakeCase(name);
    copyFileSync(seed, cfg.db);
    mkdirSync(cfg.backupRoot, { recursive: true });
    const loaded = new Set<string>([cfg.webLabel, cfg.syncLabel]);
    const boots: string[] = [];
    let serving: "old" | "new" = "old";
    const real = core.defaultDeps().run;
    const run = (cmd: string, args: string[], opts: unknown) => {
      if (cmd === "launchctl") {
        if (args[0] === "bootstrap") {
          const wd = real("plutil", ["-extract", "WorkingDirectory", "raw", args[2]!], opts).stdout.trim();
          boots.push(wd);
          if (args[2] === cfg.webPlist) serving = wd === cfg.newRelease ? "new" : "old";
          if (journal === "on-new-start" && serving === "new") writeFileSync(cfg.db + "-journal", "");
          loaded.add(args[2] === cfg.webPlist ? cfg.webLabel : cfg.syncLabel);
          return ok();
        }
        if (args[0] === "bootout") {
          const label = String(args[1]).split("/").pop()!;
          // A writer of the new release dies during the shutdown and leaves a -journal behind.
          if (journal === "on-new-bootout" && serving === "new" && label === cfg.webLabel && loaded.has(label)) writeFileSync(cfg.db + "-journal", "");
          loaded.delete(label);
          return ok();
        }
        if (args[0] === "list") return loaded.has(String(args[1])) ? ok() : { ...ok(), status: 113, stderr: "Could not find service" };
      }
      if (cmd === "lsof") return { ...ok(), status: 1 };
      return real(cmd, args, opts);
    };
    const web = (await import("node:http")).createServer((_q, s) => { s.writeHead(serving === "new" ? 500 : 200); s.end("x"); }).listen(cfg.webPort, "127.0.0.1");
    const sync = createServer().listen(cfg.syncPort, "127.0.0.1");
    await Promise.all([new Promise(d => web.once("listening", d)), new Promise(d => sync.once("listening", d))]);
    const lines: any[] = [];
    try {
      const exit = await core.main(cfg, ["switch"], { ...deps, run, log: (l: unknown) => lines.push(l), bootstrapTries: 1, probeTries: 2, baselineTries: 2, probeGapMs: 0, sleep: async () => {} });
      return { cfg, exit, lines, boots, loaded };
    } finally {
      web.closeAllConnections(); await Promise.all([new Promise(d => web.close(d)), new Promise(d => sync.close(d))]);
    }
  }

  it("switch: new release fails its probes and a -journal appears during the shutdown: hold (30), both jobs stopped, old never booted", async () => {
    const { cfg, exit, lines, boots, loaded } = await probeFails("probe-fails-journal", "on-new-bootout");
    expect(exit).toBe(30);
    expect(lines.at(-1)).toMatchObject({ hold: true, error: expect.stringMatching(/journal/) });
    expect(loaded.size).toBe(0);
    expect(boots.includes(cfg.oldRelease)).toBe(false);
  });

  it("switch: new release fails its probes with a -journal already present: hold (30) only after both new jobs are stopped", async () => {
    const { cfg, exit, lines, boots, loaded } = await probeFails("probe-fails-journal-early", "on-new-start");
    expect(exit).toBe(30);
    expect(lines.at(-1)).toMatchObject({ hold: true, error: expect.stringMatching(/journal/) });
    expect(loaded.size).toBe(0);
    expect(boots.includes(cfg.oldRelease)).toBe(false);
  });

  it("switch: new release fails its probes and the files are clean: old release started (10)", async () => {
    const { cfg, exit, boots, loaded } = await probeFails("probe-fails-clean", "none");
    expect(exit).toBe(10);
    expect(boots.slice(-2)).toEqual([cfg.oldRelease, cfg.oldRelease]);
    expect([...loaded].sort()).toEqual([cfg.syncLabel, cfg.webLabel].sort());
  });

  it("start-old alone holds (30) on a -journal once both jobs are stopped, and never boots the old release", async () => {
    const cfg = fakeCase("start-old-journal");
    copyFileSync(seed, cfg.db);
    writeFileSync(cfg.db + "-journal", "");
    const loaded = new Set<string>([cfg.webLabel, cfg.syncLabel]);
    const calls: string[][] = [];
    const run = (cmd: string, args: string[], opts: unknown) => {
      if (cmd === "launchctl") {
        calls.push(args);
        if (args[0] === "bootout") { loaded.delete(String(args[1]).split("/").pop()!); return ok(); }
        if (args[0] === "list") return loaded.has(String(args[1])) ? ok() : { ...ok(), status: 113, stderr: "Could not find service" };
        if (args[0] === "bootstrap") return ok();
      }
      if (cmd === "lsof") return { ...ok(), status: 1 };
      return core.defaultDeps().run(cmd, args, opts);
    };
    const lines: any[] = [];
    expect(await core.main(cfg, ["start-old"], { ...deps, run, log: (l: unknown) => lines.push(l), sleep: async () => {} })).toBe(30);
    expect(lines.at(-1)).toMatchObject({ hold: true, error: expect.stringMatching(/journal/) });
    expect(calls.some(a => a[0] === "bootstrap")).toBe(false);
    expect(loaded.size).toBe(0);
  });

  it("an unknown command is a usage error (64), not the HOLD instruction, and touches nothing", async () => {
    const cfg = fakeCase("usage");
    const calls: string[] = [];
    const run = (cmd: string) => { calls.push(cmd); throw new Error("no call expected"); };
    for (const argv of [["stauts"], []]) {
      const lines: any[] = [];
      expect(await core.main(cfg, argv, { ...deps, run, log: (l: unknown) => lines.push(l) })).toBe(64);
      expect(JSON.stringify(lines)).not.toMatch(/HOLD|call the owner/);
      expect(JSON.stringify(lines)).toMatch(/usage: status \| switch \| start-old/);
    }
    expect(calls).toEqual([]);
  });

  it("testConfig twice on a root whose release target is missing keeps the dangling link instead of throwing EEXIST", () => {
    const base = join(work, "dangling");
    const missing = join(base, "gone-release");
    const first = testConfig(base, { oldRelease: missing, newRelease: missing });
    expect(() => testConfig(base, { oldRelease: missing, newRelease: missing })).not.toThrow();
    expect(testConfig(base, { oldRelease: missing, newRelease: missing }).oldRelease).toBe(first.oldRelease);
  });
});
