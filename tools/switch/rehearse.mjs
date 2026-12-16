#!/usr/bin/env node
/**
 * Real-process rehearsal of the small live switch on disposable copies (checks 1, 2, 8, 10, 11 of
 * docs/plans/2026-12-11-live-switch-small.md). Test config only: test labels, ports 6020/6021, plists and data under
 * <root>. Refuses anything that is not a test config. Never imports live.mjs.
 *
 *   node tools/switch/rehearse.mjs gate <root> <seed-dir> none|follow|both
 *   node tools/switch/rehearse.mjs write-then-old <root> <seed-dir>
 *   node tools/switch/rehearse.mjs kill <root> <seed-dir> <boundary>
 *   node tools/switch/rehearse.mjs bad-new <root> <seed-dir>
 *   node tools/switch/rehearse.mjs full <root> <seed-dir>
 *   node tools/switch/rehearse.mjs baseline-refuse <root> <seed-dir>
 *   node tools/switch/rehearse.mjs cleanup <root>
 * <seed-dir> holds stash.db, canvas.db and store/ (a copy of a backup). Mock generation provider only.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as core from "./core.mjs";
import { testConfig } from "./test-config.mjs";

const BOUNDARIES = ["after-stop", "after-backup", "in-follow-tx", "after-follow-commit", "after-approval-commit", "after-one-plist", "between-starts", "during-start"];
const log = line => console.log(typeof line === "string" ? line : JSON.stringify(line));
const deps = { log };

function config(root, opts) {
  const cfg = core.checkConfig(testConfig(resolve(root), opts));
  if (cfg.mode !== "test") throw new Error("rehearse runs only with a test config");
  return cfg;
}

const xml = s => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function plist(cfg, role, release) {
  const data = dirname(cfg.db);
  const env = {
    STASH_AUTH_MODE: "open", STASH_DB: cfg.db, STASH_CANVAS_DB: join(data, "canvas.db"), STASH_STORE_MEDIA: join(data, "store"),
    STASH_GEN_PROVIDER: "mock", STASH_WEB_PORT: String(cfg.webPort), STASH_SYNC_PORT: String(cfg.syncPort),
    STASH_SYNC_URL: `ws://127.0.0.1:${cfg.syncPort}`, STASH_SYNC_ORIGINS: `http://127.0.0.1:${cfg.webPort},http://localhost:${cfg.webPort}`,
    NODE_ENV: "production", PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: process.env.HOME,
  };
  const cmd = role === "web"
    ? 'cd apps/web && exec ./node_modules/.bin/next start --hostname 127.0.0.1 --port "$STASH_WEB_PORT"'
    : "cd apps/sync && exec ./node_modules/.bin/tsx src/index.ts";
  const label = role === "web" ? cfg.webLabel : cfg.syncLabel;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>WorkingDirectory</key><string>${xml(release)}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${xml(cmd)}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(join(data, role + ".log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(data, role + ".log"))}</string>
</dict></plist>
`;
}

/** Fresh data copy (APFS clone), plists naming `release`, backup root. */
function prepare(cfg, seed, release) {
  const data = dirname(cfg.db);
  if (existsSync(data)) throw new Error(`${data} exists: use a new root`);
  mkdirSync(data, { recursive: true });
  mkdirSync(cfg.backupRoot, { recursive: true });
  mkdirSync(dirname(cfg.webPlist), { recursive: true });
  const cp = spawnSync("cp", ["-cRp", join(seed, "stash.db"), join(seed, "canvas.db"), join(seed, "store"), data + "/"], { encoding: "utf8" });
  if (cp.status !== 0) throw new Error("seed copy failed: " + cp.stderr);
  writeFileSync(cfg.webPlist, plist(cfg, "web", release));
  writeFileSync(cfg.syncPlist, plist(cfg, "sync", release));
}

/** Every row of every table, as text, per table. Taken only while both jobs are stopped. */
function rowSets(db) {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    const out = {};
    for (const { name } of d.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const value = v => v instanceof Uint8Array ? Buffer.from(v).toString("hex") : typeof v === "bigint" ? String(v) : v;
      out[name] = new Set(d.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all().map(r => JSON.stringify(Object.values(r).map(value))));
    }
    return out;
  } finally { d.close(); }
}
function rowsIntact(before, db) {
  const after = rowSets(db);
  const missing = {};
  for (const [table, rows] of Object.entries(before)) {
    const lost = [...rows].filter(r => !after[table]?.has(r)).length;
    if (lost) missing[table] = lost;
  }
  return { intact: Object.keys(missing).length === 0, missing, tables: Object.keys(before).length, rows: Object.values(before).reduce((n, s) => n + s.size, 0) };
}
function dbFacts(db) {
  const d = new DatabaseSync(db, { readOnly: true });
  try { return { problems: core.integrityProblems(d), phases: core.phaseState(d) }; } finally { d.close(); }
}

async function startOldOnCopy(cfg) {
  const p = await core.startRelease(cfg, "old", deps);
  log({ step: "old-running-before-switch", probe: p });
  if (!p.ok) throw new Error("old release does not serve on the copy");
}

async function endState(cfg, before, expected = "SWITCHED") {
  const final = await core.status(cfg, deps);
  log({ step: "final-status", outcome: final.outcome, exit: final.exit, release: final.release, probe: final.probe });
  const stop = await core.stopJobs(cfg, deps);
  const facts = dbFacts(cfg.db);
  const intact = rowsIntact(before, cfg.db);
  log({ step: "end", stopped: stop.stopped, ...facts, earlierRows: intact });
  return final.outcome === expected && stop.stopped && facts.problems.length === 0 && intact.intact;
}

const scenarios = {
  /** Checks 1 and 2: the old release serves a copy with no phase, follow only, or both. */
  async gate(root, seed, phases) {
    const cfg = config(root);
    prepare(cfg, seed, cfg.oldRelease);
    if (phases !== "none") core.applyPhase(cfg, "follow", deps);
    if (phases === "both") core.applyPhase(cfg, "approval", deps);
    log({ step: "copy", ...dbFacts(cfg.db) });
    const p = await core.startRelease(cfg, "old", deps);
    log({ step: "old-on-" + phases, probe: p });
    const stop = await core.stopJobs(cfg, deps);
    log({ step: "stopped", stopped: stop.stopped, ...dbFacts(cfg.db) });
    return p.ok && stop.stopped;
  },

  /** Check 2b: both phases, one write by the new release (a mock generation job), then the old release reads it. */
  async "write-then-old"(root, seed) {
    const cfg = config(root);
    prepare(cfg, seed, cfg.newRelease);
    core.applyPhase(cfg, "follow", deps); core.applyPhase(cfg, "approval", deps);
    const pNew = await core.startRelease(cfg, "new", deps);
    log({ step: "new-on-both", probe: pNew });
    const base = `http://127.0.0.1:${cfg.webPort}`;
    const headers = { "content-type": "application/json", origin: base };
    const ask = { mode: "generate", prompt: "switch rehearsal synthetic prompt" };
    const est = await (await fetch(base + "/api/generate/estimate", { method: "POST", headers, body: JSON.stringify(ask) })).json();
    const e = est.estimate ?? est;
    const approved = { provider: e.provider, model: e.model, resolution: e.resolution ?? null, quality: e.quality ?? null, aspect: e.aspect, sourceCount: e.sourceCount ?? 0, credits: e.credits, ...(e.approvalKey ? { key: e.approvalKey } : {}) };
    const res = await fetch(base + "/api/generate", { method: "POST", headers, body: JSON.stringify({ ...ask, provider: e.provider, maxCredits: e.credits, approved }) });
    const job = (await res.json()).job;
    log({ step: "new-wrote", status: res.status, jobId: job?.id, provider: job?.provider, approvalKey: Boolean(e.approvalKey) });
    let final = job;
    for (let i = 0; i < 30 && final && !["success", "failed", "succeeded", "completed"].includes(final.status); i++) {
      await new Promise(done => setTimeout(done, 1000));
      final = (await (await fetch(`${base}/api/generate/${job.id}`, { headers })).json()).job ?? final;
    }
    log({ step: "new-job-final", status: final?.status });
    let stop = await core.stopJobs(cfg, deps);
    const d = new DatabaseSync(cfg.db, { readOnly: true });
    const row = d.prepare("SELECT id, status, json_extract(json, '$.approvalKey') IS NOT NULL AS hasApprovalKey FROM generation_jobs WHERE id=?").get(job.id);
    d.close();
    log({ step: "row-in-db", row: row && { ...row } });
    const pOld = await core.startRelease(cfg, "old", deps);
    const read = await fetch(`${base}/api/generate/${job.id}`, { headers });
    const body = await read.json().catch(() => null);
    log({ step: "old-on-both-after-write", probe: pOld, oldReadsJob: { status: read.status, jobStatus: body?.job?.status, sameId: body?.job?.id === job.id } });
    stop = await core.stopJobs(cfg, deps);
    log({ step: "stopped", stopped: stop.stopped, ...dbFacts(cfg.db) });
    return pNew.ok && res.status === 202 && pOld.ok && read.status === 200 && body?.job?.id === job.id && stop.stopped;
  },

  /** Check 8: kill the helper at one boundary, read status, follow its row, end healthy with earlier rows intact. */
  async kill(root, seed, boundary) {
    if (!BOUNDARIES.includes(boundary)) throw new Error("boundary: " + BOUNDARIES.join("|"));
    const cfg = config(root);
    prepare(cfg, seed, cfg.oldRelease);
    const before = rowSets(cfg.db);
    await startOldOnCopy(cfg);
    const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname, "child-switch", root, boundary], { encoding: "utf8", timeout: 600000 });
    log({ step: "killed", boundary, signal: child.signal, status: child.status, lastLines: child.stdout.trim().split("\n").slice(-2) });
    if (child.signal !== "SIGKILL") throw new Error("child was not killed at " + boundary);
    const show = s => ({ outcome: s.outcome, exit: s.exit, text: s.text, release: s.release, phases: s.phases, why: s.why, action: s.action, web: s.web, sync: s.sync, plists: s.plists, files: s.files });
    let s = await core.status(cfg, deps);
    log({ step: "status-after-kill", ...show(s) });
    if (s.outcome === "HOLD" && s.action === core.ONE_JOB_UP_ACTION) {
      // The runbook's single allowed step for "one job up": boot out both, prove stopped, re-run status.
      const stop = await core.stopJobs(cfg, deps);
      log({ step: "one-job-up-bootout-both", stopped: stop.stopped, reasons: stop.reasons });
      s = await core.status(cfg, deps);
      log({ step: "status-after-bootout", ...show(s) });
    }
    if (s.outcome === "HOLD") { await core.stopJobs(cfg, deps); log({ step: "hold", note: "HOLD followed: both jobs held down" }); return false; }
    if (s.outcome === "STOPPED") log({ step: "stopped-start-old", ...(await core.startOld(cfg, deps)) });
    if (s.outcome !== "SWITCHED") {
      const again = await core.runSwitch(cfg, deps);
      log({ step: "fresh-run", result: again.result, stopToReadyMs: again.stopToReadyMs });
    }
    return endState(cfg, before);
  },

  /** Check 10: a new release that fails its probes leads to the old release running and healthy, data intact. */
  async "bad-new"(root, seed) {
    const fake = join(resolve(root), "fake-new");
    for (const app of ["web", "sync"]) {
      mkdirSync(join(fake, "apps", app, "node_modules/.bin"), { recursive: true });
      const bin = join(fake, "apps", app, "node_modules/.bin", app === "web" ? "next" : "tsx");
      writeFileSync(bin, "#!/bin/sh\necho 'fake release: refuses to start' >&2\nexit 1\n"); chmodSync(bin, 0o755);
    }
    mkdirSync(join(fake, "apps/web/.next"), { recursive: true });
    writeFileSync(join(fake, "apps/web/.next/BUILD_ID"), "fake\n");
    const cfg = config(root, { newRelease: fake });
    prepare(cfg, seed, cfg.oldRelease);
    const before = rowSets(cfg.db);
    await startOldOnCopy(cfg);
    const r = await core.runSwitch(cfg, { ...deps, probeTries: 10 });
    log({ step: "switch", result: r.result, reason: r.reason });
    const ok = await endState(cfg, before, "NOT_SWITCHED");
    return ok && r.result === "old";
  },

  /** Check 11: full run with real processes; stop-to-ready time; then rollback to old. */
  async full(root, seed) {
    const cfg = config(root);
    prepare(cfg, seed, cfg.oldRelease);
    const before = rowSets(cfg.db);
    await startOldOnCopy(cfg);
    const r = await core.runSwitch(cfg, deps);
    log({ step: "switch", result: r.result, stopToReadyMs: r.stopToReadyMs, backup: r.backup });
    const s1 = await core.status(cfg, deps);
    log({ step: "status-after-switch", outcome: s1.outcome, exit: s1.exit, release: s1.release, phases: s1.phases });
    const t0 = Date.now();
    const back = await core.startOld(cfg, deps);
    log({ step: "rollback", ...back, rollbackMs: Date.now() - t0 });
    const s2 = await core.status(cfg, deps);
    log({ step: "status-after-rollback", outcome: s2.outcome, exit: s2.exit, release: s2.release });
    // endState expects SWITCHED, so switch again (phases already applied) before ending.
    const again = await core.runSwitch(cfg, deps);
    log({ step: "switch-again", result: again.result, stopToReadyMs: again.stopToReadyMs });
    const ok = await endState(cfg, before);
    return ok && r.result === "new" && s1.outcome === "SWITCHED" && s1.exit === 0 && back.probe.ok
      && s2.outcome === "NOT_SWITCHED" && s2.exit === 10 && again.result === "new";
  },

  /** Lead item 2: the service is up but GET / answers 303. switch refuses before any bootout; the service stays up. */
  async "baseline-refuse"(root, seed) {
    const cfg = config(root);
    prepare(cfg, seed, cfg.oldRelease);
    // Web job: a stand-in under the test web label that answers 303 to every request (like Google mode's sign-in
    // redirect). Sync job: the real old release.
    const server = `require("http").createServer((q,s)=>{s.writeHead(303,{location:"/auth/sign-in"});s.end()}).listen(${cfg.webPort},"127.0.0.1")`;
    writeFileSync(cfg.webPlist, plist(cfg, "web", cfg.oldRelease).replace(/<key>ProgramArguments<\/key><array>[\s\S]*?<\/array>/,
      `<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>-e</string><string>${xml(server)}</string></array>`));
    const uid = process.getuid();
    for (const f of [cfg.syncPlist, cfg.webPlist]) {
      const r = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, f], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("bootstrap failed: " + r.stderr);
    }
    const up = async () => {
      for (let i = 0; i < 30; i++) {
        const l = [core.listeners(cfg.webPort, core.defaultDeps()), core.listeners(cfg.syncPort, core.defaultDeps())];
        if (l.every(x => x.ok && x.pids.length)) return l.map(x => x.pids);
        await new Promise(done => setTimeout(done, 1000));
      }
      return null;
    };
    const fingerprint = () => {
      const files = readdirSync(dirname(cfg.db)).filter(f => f.startsWith("stash.db")).sort();
      return files.map(f => { const p = join(dirname(cfg.db), f); return `${f}:${statSync(p).mtimeMs}:${createHash("sha256").update(readFileSync(p)).digest("hex")}`; });
    };
    const pidsBefore = await up();
    const rootStatus = (await fetch(`http://127.0.0.1:${cfg.webPort}/`, { redirect: "manual" })).status;
    log({ step: "service-up", listeners: pidsBefore, getRootStatus: rootStatus });
    const dbBefore = fingerprint(), backupsBefore = readdirSync(cfg.backupRoot);
    const bootouts = [];
    const run = (cmd, args, opts) => { if (cmd === "launchctl" && args[0] === "bootout") bootouts.push(args[1]); return core.defaultDeps().run(cmd, args, opts); };
    const exit = await core.main(cfg, ["switch"], { ...deps, run });
    const state = { web: core.jobState(cfg.webLabel, core.defaultDeps()), sync: core.jobState(cfg.syncLabel, core.defaultDeps()) };
    const pidsAfter = await up();
    const dbAfter = fingerprint(), backupsAfter = readdirSync(cfg.backupRoot);
    const same = JSON.stringify(dbBefore) === JSON.stringify(dbAfter);
    log({ step: "after-refusal", exit, bootoutCalls: bootouts, jobs: state, listenersAfter: pidsAfter, samePids: JSON.stringify(pidsBefore) === JSON.stringify(pidsAfter), dbFilesUnchanged: same, backupsBefore, backupsAfter });
    const stop = await core.stopJobs(cfg, deps);
    log({ step: "test-cleanup-stop", stopped: stop.stopped });
    return rootStatus === 303 && exit === core.REFUSED_EXIT && bootouts.length === 0 && state.web === "present" && state.sync === "present"
      && JSON.stringify(pidsBefore) === JSON.stringify(pidsAfter) && same && backupsAfter.length === backupsBefore.length && stop.stopped;
  },

  /** Kill target: run the switch and SIGKILL this process at the named boundary. */
  async "child-switch"(root, boundary) {
    const cfg = config(root);
    const at = name => { if (name === boundary) { console.log(JSON.stringify({ step: "kill", at: name })); process.kill(process.pid, "SIGKILL"); } };
    await core.runSwitch(cfg, { ...deps, at });
    return true;
  },

  /** Stop the test jobs and remove the test plists of this root. */
  async cleanup(root) {
    const cfg = config(root);
    const stop = await core.stopJobs(cfg, deps);
    for (const f of [cfg.webPlist, cfg.syncPlist]) rmSync(f, { force: true });
    log({ step: "cleanup", stopped: stop.stopped, reasons: stop.reasons });
    return stop.stopped;
  },
};

const [name, ...args] = process.argv.slice(2);
if (!scenarios[name]) { console.error("usage: rehearse.mjs " + Object.keys(scenarios).join("|") + " <root> ..."); process.exit(2); }
const ok = await scenarios[name](...args).catch(async e => {
  log({ error: e.message, hold: e instanceof core.Hold });
  try { await core.stopJobs(config(args[0]), deps); } catch {}
  return false;
});
log({ scenario: name, args: args.slice(2), pass: ok });
process.exitCode = ok ? 0 : 1;
