/**
 * Small fixed-path live switch (spec: docs/plans/2026-12-11-live-switch-small.md).
 * Stop both jobs, prove stopped, back up, apply the two generation phases in place, start a release, probe.
 * No state files, no flags, no restore. `status` only observes and prints one of four outcomes (OUTCOMES).
 * Every entry point takes one injected config; live constants live only in ./live.mjs, which no test imports.
 * This module has no top-level side effects.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { STORE_PHASE_VERSION, TABLES_PHASE_VERSION } from "../../packages/data/src/workspace-schema.ts";
import { CANVAS_PHASE_VERSION } from "../../packages/data/src/canvas-schema.ts";
import { applyGenerationFollowSchema, verifyGenerationFollowSchema, GENERATION_FOLLOW_VERSION } from "../../packages/data/src/generation-follow.ts";
import { applyGenerationApprovalSchema, verifyGenerationApprovalSchema, GENERATION_APPROVAL_VERSION } from "../../packages/data/src/generation-approval.ts";

export const KEYS = ["db", "backupRoot", "webLabel", "syncLabel", "webPlist", "syncPlist", "webPort", "syncPort", "oldRelease", "newRelease"];
/** The four outcomes of `status`; each has its own exit code. */
export const OUTCOMES = {
  SWITCHED: { exit: 0, text: "SWITCHED: both jobs run from the new release and the probes pass. Hand back." },
  NOT_SWITCHED: { exit: 10, text: "NOT SWITCHED, old release healthy: both jobs run from the old release and the probes pass. No action now; a fresh run can be planned." },
  STOPPED: { exit: 20, text: "STOPPED, database healthy: start the old release (start-old), probe it, then decide on a fresh run." },
  HOLD: { exit: 30, text: "HOLD: hold both jobs down and call the owner." },
};
/** `switch` refused on its baseline probe: nothing was stopped and nothing was opened. */
export const REFUSED_EXIT = 40;
/** An unknown command: nothing was observed or touched (sysexits EX_USAGE). */
export const USAGE_EXIT = 64;
const COMMANDS = ["status", "switch", "start-old"];
export const ONE_JOB_UP_ACTION = "boot out both jobs, prove stopped, re-run status";
/** Checked configs by identity: a copy (spread or otherwise) is never trusted and must pass checkConfig again. */
const CHECKED = new WeakSet();
const SIDECARS = ["-wal", "-shm"];

export class Hold extends Error {}
export class Refused extends Error {}
/** A start failed; both jobs were booted out, proven stopped, and the file checks pass: nothing is running. */
export class Stopped extends Error {}

// ---------- config guard ----------

// Live values are read as text from live.mjs (never imported), in a module with no other imports so that
// tools/check.sh reads the same values.
export { liveValues } from "./live-values.mjs";
import { liveValues } from "./live-values.mjs";

const norm = value => typeof value === "string" ? resolve(value) : String(value);

/** Returns a frozen, branded config. Refuses a missing key, an extra key, or a mix of live and non-live values. */
export function checkConfig(config, live = liveValues()) {
  if (!config || typeof config !== "object") throw new Error("config required");
  // Every input is validated again; a `mode` from an earlier check is recomputed, never trusted.
  const { mode: _prior, ...input } = config;
  config = input;
  for (const key of KEYS) if (config[key] === undefined || config[key] === null || config[key] === "") throw new Error(`config.${key} is required`);
  for (const key of Object.keys(config)) if (!KEYS.includes(key)) throw new Error(`config.${key} is not a config key`);
  for (const key of ["webPort", "syncPort"]) if (!Number.isInteger(config[key]) || config[key] < 1 || config[key] > 65535) throw new Error(`config.${key} must be a port`);
  for (const key of KEYS) if (!/Port$|Label$/.test(key) && !String(config[key]).startsWith("/")) throw new Error(`config.${key} must be an absolute path`);
  for (const key of KEYS) if (live[key] === undefined) throw new Error(`live.${key} missing`);
  const liveSet = new Set(KEYS.map(key => norm(live[key])));
  const isLive = KEYS.map(key => liveSet.has(norm(config[key])));
  let mode;
  if (isLive.every(Boolean) && KEYS.every(key => norm(config[key]) === norm(live[key]))) mode = "live";
  else if (isLive.some(Boolean)) throw new Error("mixed config: " + KEYS.filter((_, i) => isLive[i]).join(", ") + " equal live values");
  else {
    // A test path must not sit inside a live folder either (string check only; never stat a live path).
    const liveDirs = [dirname(norm(live.db)), norm(live.backupRoot), dirname(norm(live.webPlist)), dirname(norm(live.syncPlist))];
    for (const key of ["db", "backupRoot", "webPlist", "syncPlist"]) {
      const value = norm(config[key]);
      if (liveDirs.some(dir => value === dir || value.startsWith(dir + sep))) throw new Error(`mixed config: ${key} is inside a live folder`);
    }
    mode = "test";
  }
  const out = Object.freeze({ ...config, mode });
  CHECKED.add(out);
  return out;
}

function checked(cfg) {
  if (!CHECKED.has(cfg)) throw new Error("unchecked config");
  return cfg;
}

// ---------- injectable effects ----------

export function defaultDeps() {
  return {
    run: (cmd, args, timeout = 15000) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout, env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin:/bin` } });
      return { status: r.status, signal: r.signal, error: r.error, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    at: () => {},
    closeDb: db => db.close(),
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    log: line => console.log(typeof line === "string" ? line : JSON.stringify(line)),
    uid: () => process.getuid(),
    stopWaitMs: 30000,
    probeTries: 30,
    baselineTries: 3,
    probeGapMs: 2000,
    bootstrapTries: 6,
    bootstrapGapMs: 3000,
  };
}
const withDeps = deps => ({ ...defaultDeps(), ...deps });

// ---------- observation ----------

/** "absent" only when launchctl says so; anything unclear is "unknown". Never `launchctl print`. */
export function jobState(label, deps) {
  const r = deps.run("launchctl", ["list", label]);
  if (r.error || r.signal) return "unknown";
  if (r.status === 0) return "present";
  if (/Could not find service/.test(r.stdout + r.stderr)) return "absent";
  return "unknown";
}

/** lsof -t: exit 1 with empty stdout and stderr means "none". Any error, signal or diagnostic: cannot prove. */
function lsofPids(args, deps) {
  const r = deps.run("lsof", args);
  if (r.error || r.signal || r.stderr.trim()) return { ok: false, why: `lsof ${args.join(" ")} failed: ${(r.error?.message ?? r.signal ?? r.stderr.trim()).slice(0, 200)}` };
  if (r.status === 1 && !r.stdout.trim()) return { ok: true, pids: [] };
  if (r.status !== 0) return { ok: false, why: `lsof exit ${r.status}` };
  const pids = [...new Set(r.stdout.split("\n").map(s => s.trim()).filter(Boolean))]; // own pid counts too
  return { ok: true, pids };
}
export const listeners = (port, deps) => lsofPids(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], deps);
export const dbHolders = (db, deps) => {
  const files = [db, ...SIDECARS.map(s => db + s)].filter(f => existsSync(f));
  if (!files.length) return { ok: false, why: "database file missing" };
  return lsofPids(["-t", "--", ...files], deps);
};

/** Both labels absent, nothing listens on the two ports, no holder of the database or its sidecars. */
export function proveStopped(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const reasons = [];
  for (const label of [cfg.webLabel, cfg.syncLabel]) {
    const state = jobState(label, deps);
    if (state !== "absent") reasons.push(`${label} ${state}`);
  }
  for (const port of [cfg.webPort, cfg.syncPort]) {
    const l = listeners(port, deps);
    if (!l.ok) reasons.push(l.why); else if (l.pids.length) reasons.push(`port ${port} listened by ${l.pids.join(",")}`);
  }
  const h = dbHolders(cfg.db, deps);
  if (!h.ok) reasons.push(h.why); else if (h.pids.length) reasons.push(`database held by ${h.pids.join(",")}`);
  return { stopped: reasons.length === 0, reasons };
}

/** Main file exists, is a regular file, not a symlink, link count 1; same for -wal/-shm when present; no -journal. */
export function fileChecks(db) {
  const one = (path, required) => {
    let st;
    try { st = lstatSync(path); } catch (e) { if (e.code === "ENOENT" && !required) return; throw new Hold(`file check: ${path} missing`); }
    if (st.isSymbolicLink()) throw new Hold(`file check: ${path} is a symlink`);
    if (!st.isFile()) throw new Hold(`file check: ${path} is not a regular file`);
    if (st.nlink !== 1) throw new Hold(`file check: ${path} has ${st.nlink} links`);
  };
  one(db, true);
  for (const s of SIDECARS) one(db + s, false);
  if (existsSync(db + "-journal")) throw new Hold(`file check: ${db}-journal exists`);
}

/** Opens an existing file only: SQLite's mode=rw never creates. */
export const openExisting = (db, readOnly = false) =>
  readOnly ? new DatabaseSync(db, { readOnly: true }) : new DatabaseSync(pathToFileURL(db).href + "?mode=rw");

export function integrityProblems(db) {
  const problems = [];
  const rows = db.prepare("PRAGMA integrity_check").all().map(r => r.integrity_check);
  if (rows.length !== 1 || rows[0] !== "ok") problems.push("integrity: " + rows.slice(0, 3).join("; "));
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  if (fk.length) problems.push(`foreign keys: ${fk.length} violation(s)`);
  return problems;
}

const has = (db, sql, ...args) => Boolean(db.prepare(sql).get(...args));
/** "none", "follow", "both", or "partial" (anything not exactly one of the three). */
export function phaseState(db) {
  const followTable = has(db, "SELECT 1 FROM sqlite_schema WHERE name='generation_follow'");
  const followRow = has(db, "SELECT 1 FROM schema_migrations WHERE version=?", GENERATION_FOLLOW_VERSION);
  const approvalIndex = has(db, "SELECT 1 FROM sqlite_schema WHERE name='generation_jobs_approval'");
  const approvalRow = has(db, "SELECT 1 FROM schema_migrations WHERE version=?", GENERATION_APPROVAL_VERSION);
  const verified = fn => { try { fn(db); return true; } catch { return false; } };
  if (!followTable && !followRow && !approvalIndex && !approvalRow) return "none";
  if (!approvalIndex && !approvalRow && verified(verifyGenerationFollowSchema)) return "follow";
  if (verified(verifyGenerationFollowSchema) && verified(verifyGenerationApprovalSchema)) return "both";
  return "partial";
}

export function openJobs(db) {
  const count = (table, sql) => has(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", table) ? db.prepare(sql).get().n : 0;
  return {
    generation: count("generation_jobs", "SELECT count(*) n FROM generation_jobs WHERE status IN ('initiated','in_progress')"),
    render: count("render_jobs", "SELECT count(*) n FROM render_jobs WHERE status IN ('queued','running')"),
  };
}

const plistDir = (plist, deps) => {
  const r = deps.run("plutil", ["-extract", "WorkingDirectory", "raw", plist]);
  return r.status === 0 ? r.stdout.trim() : null;
};
function pidCwd(pid, deps) {
  const r = deps.run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]);
  const line = r.stdout.split("\n").find(l => l.startsWith("n"));
  return r.status === 0 && line ? line.slice(1) : null;
}
const inside = (path, dir) => path === dir || path.startsWith(dir + sep);
const real = path => { try { return realpathSync(path); } catch { return null; } };

// ---------- probes ----------

async function httpOk(url) {
  try { const res = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual" }); await res.arrayBuffer(); return res.status === 200; }
  catch { return false; }
}
const portAccepts = port => new Promise(done => {
  const socket = connect({ host: "127.0.0.1", port });
  const end = ok => { socket.destroy(); done(ok); };
  socket.setTimeout(5000, () => end(false));
  socket.once("connect", () => end(true)).once("error", () => end(false));
});

/** GET / 200, GET /api/items?limit=1 200, sync accepts a connection; bounded retries. No generation call. */
export async function probe(cfg, deps, tries) {
  checked(cfg); deps = withDeps(deps);
  const base = `http://127.0.0.1:${cfg.webPort}`;
  let last = {};
  for (let i = 1; i <= (tries ?? deps.probeTries); i++) {
    last = { root: await httpOk(base + "/"), items: await httpOk(base + "/api/items?limit=1"), sync: await portAccepts(cfg.syncPort), tries: i };
    if (last.root && last.items && last.sync) return { ok: true, ...last };
    if (i < (tries ?? deps.probeTries)) await deps.sleep(deps.probeGapMs);
  }
  return { ok: false, ...last };
}

// ---------- actions ----------

/** Bootout web then sync, then wait (bounded) for the stop proof. */
export async function stopJobs(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  for (const label of [cfg.webLabel, cfg.syncLabel]) deps.run("launchctl", ["bootout", `gui/${deps.uid()}/${label}`]);
  const until = Date.now() + deps.stopWaitMs;
  let proof;
  for (;;) {
    proof = proveStopped(cfg, deps);
    if (proof.stopped || Date.now() >= until) return proof;
    await deps.sleep(1000);
  }
}

/** Row hash per table (all columns, ordered by all columns), schema rows. Used to compare source and copy. */
export function contentDigest(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const q = name => '"' + name.replaceAll('"', '""') + '"';
  const value = v => v instanceof Uint8Array ? { blob: Buffer.from(v).toString("hex") } : typeof v === "bigint" ? { int: String(v) } : v;
  const rows = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${q(t)})`).all().length;
    const order = Array.from({ length: cols }, (_, i) => i + 1).join(",");
    const hash = createHash("sha256");
    let n = 0;
    for (const row of db.prepare(`SELECT * FROM ${q(t)} ORDER BY ${order}`).iterate()) { hash.update(JSON.stringify(Object.values(row).map(value)) + "\n"); n++; }
    rows[t] = { n, sha256: hash.digest("hex") };
  }
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all().map(r => ({ ...r }));
  return { schema, rows };
}

/** Reopen the copy: integrity ok, empty foreign key check, same schema, same per-table row hash as `expected`. */
export function verifyBackup(copy, expected) {
  let db;
  try {
    db = openExisting(copy, true);
    const problems = integrityProblems(db);
    if (problems.length) throw new Hold("backup verify: " + problems.join("; "));
    const got = contentDigest(db);
    if (JSON.stringify(got.schema) !== JSON.stringify(expected.schema)) throw new Hold("backup verify: schema differs");
    if (JSON.stringify(got.rows) !== JSON.stringify(expected.rows)) throw new Hold("backup verify: row hash differs");
    return { tables: Object.keys(got.rows).length, rows: Object.values(got.rows).reduce((n, r) => n + r.n, 0) };
  } catch (e) {
    throw e instanceof Hold ? e : new Hold("backup verify: " + e.message);
  } finally { try { db?.close(); } catch {} }
}

/** SQLite backup API from a read-only source into a new folder under backupRoot, then verify. */
export async function takeBackup(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const dir = join(cfg.backupRoot, `${stamp}-switch-small-${process.pid}`);
  mkdirSync(dir, { mode: 0o700 }); // fails if it exists: the folder is always new
  const copy = join(dir, "stash.db");
  let source, expected;
  try {
    source = openExisting(cfg.db, true);
    expected = contentDigest(source);
    await backup(source, copy);
  } finally { try { source?.close(); } catch {} }
  const verified = verifyBackup(copy, expected);
  return { dir, copy, ...verified };
}

/**
 * One phase: file checks, stop proof, open existing-only, BEGIN IMMEDIATE, apply, verify, COMMIT, close,
 * reopen, verify again. The result is read from the reopened database, never from an exit code or close error.
 */
export function applyPhase(cfg, phase, deps) {
  checked(cfg); deps = withDeps(deps);
  const approval = phase === "approval";
  if (!approval && phase !== "follow") throw new Error("phase must be follow or approval");
  const apply = approval ? applyGenerationApprovalSchema : applyGenerationFollowSchema;
  const verify = approval ? verifyGenerationApprovalSchema : verifyGenerationFollowSchema;
  const version = approval ? GENERATION_APPROVAL_VERSION : GENERATION_FOLLOW_VERSION;
  const prerequisites = [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, CANVAS_PHASE_VERSION, ...(approval ? [GENERATION_FOLLOW_VERSION] : [])];
  fileChecks(cfg.db);
  const proof = proveStopped(cfg, deps);
  if (!proof.stopped) throw new Hold("not proven stopped: " + proof.reasons.join("; "));
  let db = openExisting(cfg.db), status, closeError = null;
  try {
    for (const p of prerequisites) if (!has(db, "SELECT 1 FROM schema_migrations WHERE version=?", p)) throw new Hold(`${phase} requires ${p}`);
    if (has(db, "SELECT 1 FROM schema_migrations WHERE version=?", version)) { verify(db); status = "already-applied"; }
    else {
      db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      try {
        apply(db);
        verify(db);
        const problems = integrityProblems(db);
        if (problems.length) throw new Hold(problems.join("; "));
        deps.at(`in-${phase}-tx`);
        db.exec("COMMIT");
      } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
      deps.at(`after-${phase}-commit`);
      status = "applied";
    }
  } finally {
    try { deps.closeDb(db); } catch (e) { closeError = e.message; }
    db = null;
  }
  // Result from the reopened database only.
  const again = openExisting(cfg.db);
  try {
    verify(again);
    const problems = integrityProblems(again);
    if (problems.length) throw new Hold(`${phase} reopened: ${problems.join("; ")}`);
    return { phase, status, committed: true, closeError, state: phaseState(again) };
  } finally { again.close(); }
}

const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",")}}` : JSON.stringify(v);

/** Replace only WorkingDirectory: temp file beside the plist, plutil edit and lint, only that key differs, rename. */
export function setWorkingDirectory(plist, release, deps) {
  const tmp = plist + ".switch-tmp";
  copyFileSync(plist, tmp);
  const ok = r => { if (r.status !== 0) { rmSync(tmp, { force: true }); throw new Hold(`plutil failed on ${plist}`); } return r; };
  ok(deps.run("plutil", ["-replace", "WorkingDirectory", "-string", release, tmp]));
  ok(deps.run("plutil", ["-lint", "-s", tmp]));
  // Compare in memory only; plist contents are never printed.
  const json = file => { const o = JSON.parse(ok(deps.run("plutil", ["-convert", "json", "-o", "-", file])).stdout); const wd = o.WorkingDirectory; delete o.WorkingDirectory; return { wd, rest: canonical(o) }; };
  const before = json(plist), after = json(tmp);
  if (after.wd !== release || after.rest !== before.rest) { rmSync(tmp, { force: true }); throw new Hold(`plist edit of ${plist} changed more than WorkingDirectory`); }
  renameSync(tmp, plist);
}

async function bootstrap(cfg, plist, deps) {
  for (let i = 1; i <= deps.bootstrapTries; i++) {
    const r = deps.run("launchctl", ["bootstrap", `gui/${deps.uid()}`, plist]);
    if (r.status === 0) return;
    if (i < deps.bootstrapTries) await deps.sleep(deps.bootstrapGapMs);
  }
  throw new Hold(`launchctl bootstrap failed for ${plist}`);
}

/** Point both jobs at `release`, bootstrap sync then web, probe. Both jobs must be proven stopped first. */
export async function startRelease(cfg, which, deps) {
  checked(cfg); deps = withDeps(deps);
  const release = which === "new" ? cfg.newRelease : which === "old" ? cfg.oldRelease : null;
  if (!release) throw new Error("release must be old or new");
  if (!existsSync(join(release, "apps/web/.next/BUILD_ID"))) throw new Hold(`${which} release is not built: ${release}`);
  const proof = proveStopped(cfg, deps);
  if (!proof.stopped) throw new Hold("not proven stopped: " + proof.reasons.join("; "));
  try {
    setWorkingDirectory(cfg.syncPlist, release, deps);
    deps.at("after-one-plist");
    setWorkingDirectory(cfg.webPlist, release, deps);
    await bootstrap(cfg, cfg.syncPlist, deps);
    deps.at("between-starts");
    await bootstrap(cfg, cfg.webPlist, deps);
    deps.at("during-start");
  } catch (e) {
    // Never leave one job up: boot out both, prove stopped, report what then holds (STOPPED or HOLD).
    const stop = await stopJobs(cfg, deps);
    let files = "ok";
    try { fileChecks(cfg.db); } catch (f) { files = f.message; }
    const what = `${which} release failed to start (${e.message}); both jobs booted out`;
    if (stop.stopped && files === "ok") throw new Stopped(what + "; proven stopped, nothing running");
    throw new Hold(what + "; " + (stop.stopped ? "proven stopped, nothing running; " + files : "not proven stopped: " + stop.reasons.join("; ")));
  }
  return probe(cfg, deps);
}

/** Observe only. Opens the database (read-only) only when both jobs are proven stopped. */
export async function status(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const obs = { web: jobState(cfg.webLabel, deps), sync: jobState(cfg.syncLabel, deps) };
  obs.plists = { web: plistDir(cfg.webPlist, deps), sync: plistDir(cfg.syncPlist, deps) };
  const both = () => [listeners(cfg.webPort, deps), listeners(cfg.syncPort, deps)];
  let l = both();
  // A job that was just bootstrapped may not listen yet: same bounded wait as the probes.
  for (let i = 1; obs.web === "present" && obs.sync === "present" && i < deps.probeTries && !l.every(x => x.ok && x.pids.length); i++) {
    await deps.sleep(deps.probeGapMs); l = both();
  }
  obs.listeners = l.map(x => x.ok ? x.pids : x.why);
  try { fileChecks(cfg.db); obs.files = "ok"; } catch (e) { obs.files = e.message; }
  const row = (name, extra = {}) => ({ outcome: name, exit: OUTCOMES[name].exit, text: OUTCOMES[name].text, ...obs, ...extra });
  if ((obs.web === "present") !== (obs.sync === "present") && [obs.web, obs.sync].every(x => x === "present" || x === "absent")) {
    // One job up, one absent: a named state. The single allowed step is ONE_JOB_UP_ACTION.
    return row("HOLD", { why: "one job up", action: ONE_JOB_UP_ACTION });
  }
  if (obs.web === "present" && obs.sync === "present") {
    if (!l.every(x => x.ok && x.pids.length)) return row("HOLD", { why: "jobs loaded but not both listening" });
    const which = ["new", "old"].find(w => obs.plists.web === cfg[w + "Release"] && obs.plists.sync === cfg[w + "Release"]);
    const dir = which && real(cfg[which + "Release"]);
    const cwds = l.flatMap(x => x.pids).map(pid => pidCwd(pid, deps));
    if (!dir || !cwds.every(c => c && inside(c, dir))) return row("HOLD", { why: "listeners do not run from one release named in both plists" });
    const p = await probe(cfg, deps);
    if (!p.ok) return row("HOLD", { why: "probes fail", probe: p });
    if (obs.files !== "ok") return row("HOLD", { why: obs.files }); // lstat only; -wal/-shm are normal while jobs run
    // Running jobs: the database is not opened (spec decision 3). For SWITCHED the phases are inferred from the
    // helper's order (new starts only after both phases verified on the reopened database), not read here.
    return row(which === "new" ? "SWITCHED" : "NOT_SWITCHED", { release: which, probe: p,
      ...(which === "new" ? { phases: "inferred from the helper's order; see the run's approval step output" } : {}) });
  }
  const proof = proveStopped(cfg, deps);
  if (!proof.stopped) return row("HOLD", { why: proof.reasons });
  if (obs.files !== "ok") return row("HOLD", { why: obs.files });
  let db;
  try {
    db = openExisting(cfg.db, true);
    const problems = integrityProblems(db);
    if (problems.length) return row("HOLD", { why: problems });
    const phases = phaseState(db);
    if (phases === "partial") return row("HOLD", { why: "partial schema object", phases });
    return row("STOPPED", { phases, openJobs: openJobs(db) });
  } catch (e) {
    return row("HOLD", { why: "cannot read database: " + e.message });
  } finally { try { db?.close(); } catch {} }
}

/**
 * Row 2 action: prove stopped (bootout first), file checks, start the old release, probe. Files that fail the
 * checks once both jobs are down hold (throws Hold): never boot the old release on them. Old does not start: hold.
 */
export async function startOld(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const stop = await stopJobs(cfg, deps);
  if (!stop.stopped) throw new Hold("cannot prove stopped: " + stop.reasons.join("; "));
  fileChecks(cfg.db);
  const p = await startRelease(cfg, "old", deps);
  if (!p.ok) { await stopJobs(cfg, deps); throw new Hold("old release does not serve"); }
  return { release: "old", probe: p };
}

/**
 * Full run: baseline probe of the running service (refuse before any bootout if it fails), stop, prove, file
 * checks, integrity, backup, follow, approval, start new, probe; new fails: old.
 */
export async function runSwitch(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  // Same probes as after the start; a service that cannot pass them now would hold after the switch.
  const baseline = await probe(cfg, deps, deps.baselineTries);
  if (!baseline.ok) throw new Refused("baseline probe of the running service failed; nothing stopped, nothing opened: " + JSON.stringify(baseline));
  const t0 = Date.now(), steps = [];
  const step = (name, data = {}) => { const s = { step: name, ms: Date.now() - t0, ...data }; steps.push(s); deps.log(s); };
  step("baseline", { probe: baseline });
  const stop = await stopJobs(cfg, deps);
  if (!stop.stopped) throw new Hold("cannot prove stopped: " + stop.reasons.join("; "));
  step("stopped");
  deps.at("after-stop");
  fileChecks(cfg.db);
  let db = openExisting(cfg.db, true), open;
  try {
    const problems = integrityProblems(db);
    if (problems.length) throw new Hold("integrity after stop: " + problems.join("; "));
    if (phaseState(db) === "partial") throw new Hold("partial schema object after stop");
    open = openJobs(db);
  } finally { db.close(); db = null; }
  if (open.generation || open.render) {
    step("open-jobs", { open });
    const old = await startOld(cfg, deps);
    step("old-started", old);
    return { result: "old", reason: "open jobs after stop", open, steps };
  }
  const saved = await takeBackup(cfg, deps);
  step("backup", saved);
  deps.at("after-backup");
  step("follow", applyPhase(cfg, "follow", deps));
  step("approval", applyPhase(cfg, "approval", deps));
  let p;
  try { p = await startRelease(cfg, "new", deps); }
  catch (e) { p = { ok: false, error: e.message }; }
  if (p.ok) { step("new-ready", { probe: p }); return { result: "new", stopToReadyMs: Date.now() - t0, backup: saved.dir, steps }; }
  step("new-failed", { probe: p });
  // startOld stops both jobs first, then runs the file checks; files that fail them hold with nothing running.
  const old = await startOld(cfg, deps);
  step("old-started", old);
  return { result: "old", reason: "new release failed its probes", backup: saved.dir, steps };
}

/**
 * CLI body shared by live.mjs and the test driver. status: the outcome's exit (0, 10, 20, 30).
 * switch: 0 new release running, 10 old release running (rollback or open jobs), 20 a start failed and nothing
 * is running (both jobs booted out, proven stopped, file checks pass), 30 hold, 40 refused (nothing stopped).
 * start-old: 10 old release running, 20 a start failed and nothing is running, 30 hold. Any other command: 64, nothing
 * observed or touched.
 */
export async function main(config, argv, deps) {
  const cfg = checkConfig(config);
  const command = argv[0];
  const out = withDeps(deps).log;
  if (!COMMANDS.includes(command)) { out({ usage: true, error: "usage: status | switch | start-old" }); return USAGE_EXIT; }
  try {
    if (command === "status") { const s = await status(cfg, deps); out(s); return s.exit; }
    if (command === "switch") { const r = await runSwitch(cfg, deps); out(r); return r.result === "new" ? 0 : 10; }
    out(await startOld(cfg, deps)); return 10; // start-old
  } catch (e) {
    if (e instanceof Stopped) { out({ outcome: "STOPPED", nothingRunning: true, error: e.message, text: "STOPPED after a failed start: nothing is running. Run status and follow its outcome." }); return OUTCOMES.STOPPED.exit; }
    if (e instanceof Refused) { out({ refused: true, error: e.message }); return REFUSED_EXIT; }
    out({ hold: e instanceof Hold, error: e.message, text: OUTCOMES.HOLD.text });
    return OUTCOMES.HOLD.exit;
  }
}
