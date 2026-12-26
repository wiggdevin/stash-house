/** Small fixed-path live switch: stop, prove stopped, backup, apply follow/approval/insights/inspiration phases, start, probe. */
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
import { applyItemInsightsSchema, verifyItemInsightsSchema, itemInsightsState, ITEM_INSIGHTS_VERSION } from "../../packages/data/src/item-insights.ts";
import { applyInspirationSchema, verifyInspirationSchema, inspirationState, INSPIRATION_VERSION } from "../../packages/data/src/inspiration-schema.ts";
import { liveValues } from "./live-values.mjs";

export { liveValues };
export const KEYS = ["db", "backupRoot", "webLabel", "syncLabel", "webPlist", "syncPlist", "webPort", "syncPort", "oldRelease", "newRelease"];
export const OUTCOMES = {
  SWITCHED: { exit: 0, text: "SWITCHED: both jobs run from the new release and the probes pass. Hand back." },
  NOT_SWITCHED: { exit: 10, text: "NOT SWITCHED, old release healthy: both jobs run from the old release and the probes pass. No action now; a fresh run can be planned." },
  STOPPED: { exit: 20, text: "STOPPED, database healthy: start the old release (start-old), probe it, then decide on a fresh run." },
  HOLD: { exit: 30, text: "HOLD: hold both jobs down and call the owner." },
};
export const REFUSED_EXIT = 40;
export const ONE_JOB_UP_ACTION = "boot out both jobs, prove stopped, re-run status";
const USAGE_EXIT = 64, COMMANDS = ["status", "switch", "start-old"], CHECKED = new WeakSet(), SIDECARS = ["-wal", "-shm"];

export class Hold extends Error {}
export class Refused extends Error {}
export class Stopped extends Error {}

const norm = v => typeof v === "string" ? resolve(v) : String(v);
const checked = cfg => { if (!CHECKED.has(cfg)) throw new Error("unchecked config"); return cfg; };
const openExisting = (db, readOnly = false) => readOnly ? new DatabaseSync(db, { readOnly: true }) : new DatabaseSync(pathToFileURL(db).href + "?mode=rw");
const withDb = (path, readOnly, fn) => { let db; try { db = openExisting(path, readOnly); return fn(db); } finally { try { db?.close(); } catch {} } };
const has = (db, sql, ...args) => Boolean(db.prepare(sql).get(...args));
const inside = (p, dir) => p === dir || p.startsWith(dir + sep);
const real = p => { try { return realpathSync(p); } catch { return null; } };

export function checkConfig(config, live = liveValues()) {
  if (!config || typeof config !== "object") throw new Error("config required");
  const { mode: _prior, ...input } = config;
  config = input;
  for (const k of KEYS) if (config[k] === undefined || config[k] === null || config[k] === "") throw new Error(`config.${k} is required`);
  for (const k of Object.keys(config)) if (!KEYS.includes(k)) throw new Error(`config.${k} is not a config key`);
  for (const k of ["webPort", "syncPort"]) if (!Number.isInteger(config[k]) || config[k] < 1 || config[k] > 65535) throw new Error(`config.${k} must be a port`);
  for (const k of KEYS) if (!/Port$|Label$/.test(k) && !String(config[k]).startsWith("/")) throw new Error(`config.${k} must be an absolute path`);
  for (const k of KEYS) if (live[k] === undefined) throw new Error(`live.${k} missing`);
  const liveSet = new Set(KEYS.map(k => norm(live[k]))), isLive = KEYS.map(k => liveSet.has(norm(config[k])));
  let mode = "test";
  if (isLive.every(Boolean) && KEYS.every(k => norm(config[k]) === norm(live[k]))) mode = "live";
  else if (isLive.some(Boolean)) throw new Error("mixed config: " + KEYS.filter((_, i) => isLive[i]).join(", ") + " equal live values");
  else {
    const liveDirs = [dirname(norm(live.db)), norm(live.backupRoot), dirname(norm(live.webPlist)), dirname(norm(live.syncPlist))];
    for (const k of ["db", "backupRoot", "webPlist", "syncPlist"])
      if (liveDirs.some(dir => inside(norm(config[k]), dir))) throw new Error(`mixed config: ${k} is inside a live folder`);
  }
  const out = Object.freeze({ ...config, mode });
  CHECKED.add(out);
  return out;
}

export const defaultDeps = () => ({
  run: (cmd, args, timeout = 15000) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout, env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin:/bin` } });
    return { status: r.status, signal: r.signal, error: r.error, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  at: () => {}, closeDb: db => db.close(), sleep: ms => new Promise(done => setTimeout(done, ms)),
  log: line => console.log(typeof line === "string" ? line : JSON.stringify(line)), uid: () => process.getuid(),
  stopWaitMs: 30000, probeTries: 30, baselineTries: 3, probeGapMs: 2000, bootstrapTries: 6, bootstrapGapMs: 3000,
});
const withDeps = deps => ({ ...defaultDeps(), ...deps });

export function jobState(label, deps) {
  const r = deps.run("launchctl", ["list", label]);
  return r.error || r.signal ? "unknown" : r.status === 0 ? "present" : /Could not find service/.test(r.stdout + r.stderr) ? "absent" : "unknown";
}
function lsofPids(args, deps) {
  const r = deps.run("lsof", args);
  if (r.error || r.signal || r.stderr.trim()) return { ok: false, why: `lsof ${args.join(" ")} failed: ${(r.error?.message ?? r.signal ?? r.stderr.trim()).slice(0, 200)}` };
  if (r.status === 1 && !r.stdout.trim()) return { ok: true, pids: [] };
  if (r.status !== 0) return { ok: false, why: `lsof exit ${r.status}` };
  return { ok: true, pids: [...new Set(r.stdout.split("\n").map(s => s.trim()).filter(Boolean))] };
}
export const listeners = (port, deps) => lsofPids(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], deps);
const dbHolders = (db, deps) => { const f = [db, ...SIDECARS.map(s => db + s)].filter(existsSync); return f.length ? lsofPids(["-t", "--", ...f], deps) : { ok: false, why: "database file missing" }; };

export function proveStopped(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const reasons = [];
  for (const label of [cfg.webLabel, cfg.syncLabel]) { const s = jobState(label, deps); if (s !== "absent") reasons.push(`${label} ${s}`); }
  for (const port of [cfg.webPort, cfg.syncPort]) { const l = listeners(port, deps); if (!l.ok) reasons.push(l.why); else if (l.pids.length) reasons.push(`port ${port} listened by ${l.pids.join(",")}`); }
  const h = dbHolders(cfg.db, deps);
  if (!h.ok) reasons.push(h.why); else if (h.pids.length) reasons.push(`database held by ${h.pids.join(",")}`);
  return { stopped: reasons.length === 0, reasons };
}
const assertStopped = (cfg, deps, msg = "not proven stopped") => { const p = proveStopped(cfg, deps); if (!p.stopped) throw new Hold(`${msg}: ${p.reasons.join("; ")}`); };

export function fileChecks(db) {
  for (const [p, req] of [[db, true], ...SIDECARS.map(s => [db + s, false])]) {
    let st;
    try { st = lstatSync(p); } catch (e) { if (e.code === "ENOENT" && !req) continue; throw new Hold(`file check: ${p} missing`); }
    if (st.isSymbolicLink()) throw new Hold(`file check: ${p} is a symlink`);
    if (!st.isFile()) throw new Hold(`file check: ${p} is not a regular file`);
    if (st.nlink !== 1) throw new Hold(`file check: ${p} has ${st.nlink} links`);
  }
  if (existsSync(db + "-journal")) throw new Hold(`file check: ${db}-journal exists`);
}
export function integrityProblems(db) {
  const problems = [], rows = db.prepare("PRAGMA integrity_check").all().map(r => r.integrity_check);
  if (rows.length !== 1 || rows[0] !== "ok") problems.push("integrity: " + rows.slice(0, 3).join("; "));
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  if (fk.length) problems.push(`foreign keys: ${fk.length} violation(s)`);
  return problems;
}
export function phaseState(db) {
  const ft = has(db, "SELECT 1 FROM sqlite_schema WHERE name='generation_follow'");
  const fr = has(db, "SELECT 1 FROM schema_migrations WHERE version=?", GENERATION_FOLLOW_VERSION);
  const ai = has(db, "SELECT 1 FROM sqlite_schema WHERE name='generation_jobs_approval'");
  const ar = has(db, "SELECT 1 FROM schema_migrations WHERE version=?", GENERATION_APPROVAL_VERSION);
  const ok = fn => { try { fn(db); return true; } catch { return false; } };
  if (!ft && !fr && !ai && !ar) return "none";
  if (!ai && !ar && ok(verifyGenerationFollowSchema)) return "follow";
  return ok(verifyGenerationFollowSchema) && ok(verifyGenerationApprovalSchema) ? "both" : "partial";
}
/** Item insights, tracked apart from phaseState: "none" | "full" | "partial". Full before both generation phases is partial. */
export function insightsState(db) {
  const s = itemInsightsState(db);
  return s === "full" && phaseState(db) !== "both" ? "partial" : s;
}
const anyPartial = db => [phaseState(db), insightsState(db), inspirationState(db)].includes("partial");
const openJobs = db => {
  const count = (t, sql) => has(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", t) ? db.prepare(sql).get().n : 0;
  return {
    generation: count("generation_jobs", "SELECT count(*) n FROM generation_jobs WHERE status IN ('initiated','in_progress')"),
    render: count("render_jobs", "SELECT count(*) n FROM render_jobs WHERE status IN ('queued','running')"),
  };
};

const plistDir = (plist, deps) => { const r = deps.run("plutil", ["-extract", "WorkingDirectory", "raw", plist]); return r.status === 0 ? r.stdout.trim() : null; };
const pidCwd = (pid, deps) => { const r = deps.run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]), l = r.stdout.split("\n").find(x => x.startsWith("n")); return r.status === 0 && l ? l.slice(1) : null; };
const httpStatus = async url => { try { const r = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual" }); await r.arrayBuffer(); return r.status; } catch { return 0; } };
const portAccepts = port => new Promise(done => {
  const s = connect({ host: "127.0.0.1", port }), end = ok => { s.destroy(); done(ok); };
  s.setTimeout(5000, () => end(false)); s.once("connect", () => end(true)).once("error", () => end(false));
});

/**
 * /api/health answers 200 when the server can open its stores. The pages must still answer: 200 with sign-in off, and
 * with sign-in on the 403 that every loopback address but the health one gets. A release from before the health route
 * has a 404 there and is judged by its pages alone, so it can still be the baseline of a switch or its way back.
 */
const serves = ({ health, root, items }) => {
  const pages = code => root === code && items === code;
  return health === 200 ? pages(200) || pages(403) : health === 404 && pages(200);
};

export async function probe(cfg, deps, tries) {
  checked(cfg); deps = withDeps(deps);
  const base = `http://127.0.0.1:${cfg.webPort}`, limit = tries ?? deps.probeTries;
  let last = {};
  for (let i = 1; i <= limit; i++) {
    const [health, root, items, sync] = await Promise.all([httpStatus(base + "/api/health"), httpStatus(base + "/"), httpStatus(base + "/api/items?limit=1"), portAccepts(cfg.syncPort)]);
    last = { health, root, items, sync, tries: i };
    if (serves(last) && last.sync) return { ok: true, ...last };
    if (i < limit) await deps.sleep(deps.probeGapMs);
  }
  return { ok: false, ...last };
}

export async function stopJobs(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  for (const label of [cfg.webLabel, cfg.syncLabel]) deps.run("launchctl", ["bootout", `gui/${deps.uid()}/${label}`]);
  const until = Date.now() + deps.stopWaitMs;
  for (;;) { const proof = proveStopped(cfg, deps); if (proof.stopped || Date.now() >= until) return proof; await deps.sleep(1000); }
}

export function contentDigest(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const q = n => '"' + n.replaceAll('"', '""') + '"';
  const val = v => v instanceof Uint8Array ? { blob: Buffer.from(v).toString("hex") } : typeof v === "bigint" ? { int: String(v) } : v;
  const rows = {};
  for (const t of tables) {
    const order = Array.from({ length: db.prepare(`PRAGMA table_info(${q(t)})`).all().length }, (_, i) => i + 1).join(","), hash = createHash("sha256");
    let n = 0;
    for (const row of db.prepare(`SELECT * FROM ${q(t)} ORDER BY ${order}`).iterate()) { hash.update(JSON.stringify(Object.values(row).map(val)) + "\n"); n++; }
    rows[t] = { n, sha256: hash.digest("hex") };
  }
  return { schema: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all().map(r => ({ ...r })), rows };
}

export function verifyBackup(copy, expected) {
  try {
    return withDb(copy, true, db => {
      const problems = integrityProblems(db);
      if (problems.length) throw new Hold("backup verify: " + problems.join("; "));
      const got = contentDigest(db);
      if (JSON.stringify(got.schema) !== JSON.stringify(expected.schema)) throw new Hold("backup verify: schema differs");
      if (JSON.stringify(got.rows) !== JSON.stringify(expected.rows)) throw new Hold("backup verify: row hash differs");
      return { tables: Object.keys(got.rows).length, rows: Object.values(got.rows).reduce((n, r) => n + r.n, 0) };
    });
  } catch (e) { throw e instanceof Hold ? e : new Hold("backup verify: " + e.message); }
}

export async function takeBackup(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const dir = join(cfg.backupRoot, `${stamp}-switch-small-${process.pid}`), copy = join(dir, "stash.db");
  mkdirSync(dir, { mode: 0o700 });
  let src, expected;
  try { src = openExisting(cfg.db, true); expected = contentDigest(src); await backup(src, copy); } finally { try { src?.close(); } catch {} }
  return { dir, copy, ...verifyBackup(copy, expected) };
}

export function applyPhase(cfg, phase, deps) {
  checked(cfg); deps = withDeps(deps);
  const spec = {
    follow: [applyGenerationFollowSchema, verifyGenerationFollowSchema, GENERATION_FOLLOW_VERSION, []],
    approval: [applyGenerationApprovalSchema, verifyGenerationApprovalSchema, GENERATION_APPROVAL_VERSION, [GENERATION_FOLLOW_VERSION]],
    insights: [applyItemInsightsSchema, verifyItemInsightsSchema, ITEM_INSIGHTS_VERSION, [GENERATION_FOLLOW_VERSION, GENERATION_APPROVAL_VERSION]],
    inspiration: [applyInspirationSchema, verifyInspirationSchema, INSPIRATION_VERSION, []],
  }[phase];
  if (!spec) throw new Error("phase must be follow, approval, insights or inspiration");
  const [apply, verify, version, after] = spec;
  const prereqs = [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, CANVAS_PHASE_VERSION, ...after];
  fileChecks(cfg.db); assertStopped(cfg, deps);
  let db = openExisting(cfg.db), status, closeError = null;
  try {
    for (const p of prereqs) if (!has(db, "SELECT 1 FROM schema_migrations WHERE version=?", p)) throw new Hold(`${phase} requires ${p}`);
    if (has(db, "SELECT 1 FROM schema_migrations WHERE version=?", version)) { verify(db); status = "already-applied"; }
    else {
      db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      try {
        apply(db); verify(db);
        const problems = integrityProblems(db);
        if (problems.length) throw new Hold(problems.join("; "));
        deps.at(`in-${phase}-tx`); db.exec("COMMIT");
      } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
      deps.at(`after-${phase}-commit`); status = "applied";
    }
  } finally { try { deps.closeDb(db); } catch (e) { closeError = e.message; } }
  return withDb(cfg.db, false, again => {
    verify(again);
    const problems = integrityProblems(again);
    if (problems.length) throw new Hold(`${phase} reopened: ${problems.join("; ")}`);
    return { phase, status, committed: true, closeError, state: phaseState(again), insights: insightsState(again), inspiration: inspirationState(again) };
  });
}

const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",")}}` : JSON.stringify(v);
function setWorkingDirectory(plist, release, deps) {
  const tmp = plist + ".switch-tmp";
  copyFileSync(plist, tmp);
  const ok = r => { if (r.status !== 0) { rmSync(tmp, { force: true }); throw new Hold(`plutil failed on ${plist}`); } return r; };
  ok(deps.run("plutil", ["-replace", "WorkingDirectory", "-string", release, tmp]));
  ok(deps.run("plutil", ["-lint", "-s", tmp]));
  const read = f => { const o = JSON.parse(ok(deps.run("plutil", ["-convert", "json", "-o", "-", f])).stdout); const wd = o.WorkingDirectory; delete o.WorkingDirectory; return { wd, rest: canonical(o) }; };
  if (read(tmp).wd !== release || read(tmp).rest !== read(plist).rest) { rmSync(tmp, { force: true }); throw new Hold(`plist edit of ${plist} changed more than WorkingDirectory`); }
  renameSync(tmp, plist);
}
async function bootstrap(plist, deps) {
  for (let i = 1; i <= deps.bootstrapTries; i++) {
    if (deps.run("launchctl", ["bootstrap", `gui/${deps.uid()}`, plist]).status === 0) return;
    if (i < deps.bootstrapTries) await deps.sleep(deps.bootstrapGapMs);
  }
  throw new Hold(`launchctl bootstrap failed for ${plist}`);
}

export async function startRelease(cfg, which, deps) {
  checked(cfg); deps = withDeps(deps);
  const release = which === "new" ? cfg.newRelease : which === "old" ? cfg.oldRelease : null;
  if (!release) throw new Error("release must be old or new");
  if (!existsSync(join(release, "apps/web/.next/BUILD_ID"))) throw new Hold(`${which} release is not built: ${release}`);
  assertStopped(cfg, deps);
  try {
    setWorkingDirectory(cfg.syncPlist, release, deps); deps.at("after-one-plist");
    setWorkingDirectory(cfg.webPlist, release, deps);
    await bootstrap(cfg.syncPlist, deps); deps.at("between-starts");
    await bootstrap(cfg.webPlist, deps); deps.at("during-start");
  } catch (e) {
    const stop = await stopJobs(cfg, deps);
    let files = "ok"; try { fileChecks(cfg.db); } catch (f) { files = f.message; }
    const what = `${which} release failed to start (${e.message}); both jobs booted out`;
    if (stop.stopped && files === "ok") throw new Stopped(what + "; proven stopped, nothing running");
    throw new Hold(what + "; " + (stop.stopped ? "proven stopped, nothing running; " + files : "not proven stopped: " + stop.reasons.join("; ")));
  }
  return probe(cfg, deps);
}

export async function status(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const obs = { web: jobState(cfg.webLabel, deps), sync: jobState(cfg.syncLabel, deps), plists: { web: plistDir(cfg.webPlist, deps), sync: plistDir(cfg.syncPlist, deps) } };
  const both = () => [listeners(cfg.webPort, deps), listeners(cfg.syncPort, deps)];
  let l = both();
  for (let i = 1; obs.web === "present" && obs.sync === "present" && i < deps.probeTries && !l.every(x => x.ok && x.pids.length); i++) { await deps.sleep(deps.probeGapMs); l = both(); }
  obs.listeners = l.map(x => x.ok ? x.pids : x.why);
  try { fileChecks(cfg.db); obs.files = "ok"; } catch (e) { obs.files = e.message; }
  const row = (name, extra = {}) => ({ outcome: name, exit: OUTCOMES[name].exit, text: OUTCOMES[name].text, ...obs, ...extra });
  if ((obs.web === "present") !== (obs.sync === "present") && [obs.web, obs.sync].every(x => x === "present" || x === "absent"))
    return row("HOLD", { why: "one job up", action: ONE_JOB_UP_ACTION });
  if (obs.web === "present" && obs.sync === "present") {
    if (!l.every(x => x.ok && x.pids.length)) return row("HOLD", { why: "jobs loaded but not both listening" });
    const which = ["new", "old"].find(w => obs.plists.web === cfg[w + "Release"] && obs.plists.sync === cfg[w + "Release"]), dir = which && real(cfg[which + "Release"]);
    if (!dir || !l.flatMap(x => x.pids).map(pid => pidCwd(pid, deps)).every(c => c && inside(c, dir)))
      return row("HOLD", { why: "listeners do not run from one release named in both plists" });
    const p = await probe(cfg, deps);
    if (!p.ok) return row("HOLD", { why: "probes fail", probe: p });
    if (obs.files !== "ok") return row("HOLD", { why: obs.files });
    return row(which === "new" ? "SWITCHED" : "NOT_SWITCHED", { release: which, probe: p,
      ...(which === "new" ? { phases: "inferred from the helper's order; see the run's step output" } : {}) });
  }
  const proof = proveStopped(cfg, deps);
  if (!proof.stopped) return row("HOLD", { why: proof.reasons });
  if (obs.files !== "ok") return row("HOLD", { why: obs.files });
  try {
    return withDb(cfg.db, true, db => {
      const problems = integrityProblems(db);
      if (problems.length) return row("HOLD", { why: problems });
      const phases = phaseState(db), insights = insightsState(db), inspiration = inspirationState(db);
      return anyPartial(db) ? row("HOLD", { why: "partial schema object", phases, insights, inspiration }) : row("STOPPED", { phases, insights, inspiration, openJobs: openJobs(db) });
    });
  } catch (e) { return row("HOLD", { why: "cannot read database: " + e.message }); }
}

export async function startOld(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const stop = await stopJobs(cfg, deps);
  if (!stop.stopped) throw new Hold("cannot prove stopped: " + stop.reasons.join("; "));
  fileChecks(cfg.db);
  const p = await startRelease(cfg, "old", deps);
  if (!p.ok) { await stopJobs(cfg, deps); throw new Hold("old release does not serve"); }
  return { release: "old", probe: p };
}

export async function runSwitch(cfg, deps) {
  checked(cfg); deps = withDeps(deps);
  const baseline = await probe(cfg, deps, deps.baselineTries);
  if (!baseline.ok) throw new Refused("baseline probe of the running service failed; nothing stopped, nothing opened: " + JSON.stringify(baseline));
  const t0 = Date.now(), steps = [];
  const step = (name, data = {}) => { const s = { step: name, ms: Date.now() - t0, ...data }; steps.push(s); deps.log(s); };
  step("baseline", { probe: baseline });
  const stop = await stopJobs(cfg, deps);
  if (!stop.stopped) throw new Hold("cannot prove stopped: " + stop.reasons.join("; "));
  step("stopped"); deps.at("after-stop"); fileChecks(cfg.db);
  const open = withDb(cfg.db, true, db => {
    const problems = integrityProblems(db);
    if (problems.length) throw new Hold("integrity after stop: " + problems.join("; "));
    if (anyPartial(db)) throw new Hold("partial schema object after stop");
    return openJobs(db);
  });
  if (open.generation || open.render) {
    step("open-jobs", { open }); step("old-started", await startOld(cfg, deps));
    return { result: "old", reason: "open jobs after stop", open, steps };
  }
  const saved = await takeBackup(cfg, deps);
  step("backup", saved); deps.at("after-backup");
  step("follow", applyPhase(cfg, "follow", deps)); step("approval", applyPhase(cfg, "approval", deps));
  step("insights", applyPhase(cfg, "insights", deps));
  try { step("inspiration", applyPhase(cfg, "inspiration", deps)); }
  catch (e) {
    // Rolled back or refused, and the old release never reads this table, so it can serve again. A Hold still holds.
    if (e instanceof Hold) throw e;
    step("inspiration-failed", { error: e.message }); step("old-started", await startOld(cfg, deps));
    return { result: "old", reason: "inspiration step failed", backup: saved.dir, steps };
  }
  let p; try { p = await startRelease(cfg, "new", deps); } catch (e) { p = { ok: false, error: e.message }; }
  if (p.ok) { step("new-ready", { probe: p }); return { result: "new", stopToReadyMs: Date.now() - t0, backup: saved.dir, steps }; }
  step("new-failed", { probe: p }); step("old-started", await startOld(cfg, deps));
  return { result: "old", reason: "new release failed its probes", backup: saved.dir, steps };
}

export async function main(config, argv, deps) {
  const cfg = checkConfig(config), command = argv[0], out = withDeps(deps).log;
  if (!COMMANDS.includes(command)) { out({ usage: true, error: "usage: status | switch | start-old" }); return USAGE_EXIT; }
  try {
    if (command === "status") { const s = await status(cfg, deps); out(s); return s.exit; }
    if (command === "switch") { const r = await runSwitch(cfg, deps); out(r); return r.result === "new" ? 0 : 10; }
    out(await startOld(cfg, deps)); return 10;
  } catch (e) {
    if (e instanceof Stopped) { out({ outcome: "STOPPED", nothingRunning: true, error: e.message, text: "STOPPED after a failed start: nothing is running. Run status and follow its outcome." }); return OUTCOMES.STOPPED.exit; }
    if (e instanceof Refused) { out({ refused: true, error: e.message }); return REFUSED_EXIT; }
    out({ hold: e instanceof Hold, error: e.message, text: OUTCOMES.HOLD.text }); return OUTCOMES.HOLD.exit;
  }
}
