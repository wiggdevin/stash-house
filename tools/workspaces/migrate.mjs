#!/usr/bin/env node
/** Offline workspace migration CLI: tables, store, canvas, generation-follow, generation-approval, item-insights, inspiration, restyle. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { DatabaseSync, backup } from "node:sqlite";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { ensurePersonalOwnerRow, PERSONAL_WORKSPACE_ID } from "../../packages/data/src/personal-owner.ts";
import { IDENTITY_SCHEMA } from "../../packages/data/src/auth-schema.ts";
import { IDENTITY_TABLES, STORE_PHASE_VERSION, MEDIA_SCHEMA, TABLES_PHASE_VERSION, TENANT_TABLES, WORKSPACE_SCHEMA } from "../../packages/data/src/workspace-schema.ts";
import { CANVAS_PHASE_VERSION, CANVAS_UPDATE_SCHEMA, SYNC_GRANT_SCHEMA, requireRunAuthorityShape } from "../../packages/data/src/canvas-schema.ts";
import { applyGenerationFollowSchema, verifyGenerationFollowSchema, GENERATION_FOLLOW_VERSION, GENERATION_FOLLOW_DIGEST } from "../../packages/data/src/generation-follow.ts";
import { applyGenerationApprovalSchema, verifyGenerationApprovalSchema, GENERATION_APPROVAL_VERSION, GENERATION_APPROVAL_DIGEST } from "../../packages/data/src/generation-approval.ts";
import { applyItemInsightsSchema, verifyItemInsightsSchema, ITEM_INSIGHTS_VERSION, ITEM_INSIGHTS_DIGEST } from "../../packages/data/src/item-insights.ts";
import { applyInspirationSchema, verifyInspirationSchema, INSPIRATION_VERSION, INSPIRATION_DIGEST } from "../../packages/data/src/inspiration-schema.ts";
import { applyRestyleSchema, verifyRestyleSchema, RESTYLE_VERSION, RESTYLE_DIGEST } from "../../packages/data/src/restyle-schema.ts";
import { canvasMigrationState } from "../../packages/doc/src/migration.ts";

const tables = Object.keys(TENANT_TABLES), personal = PERSONAL_WORKSPACE_ID;
const dropped = new Set(["credentials", "credential_usage"]), FILE_SUFFIXES = ["", "-wal", "-shm"];
const STAGE_PREFIX = ".migration-", STAGE_MARKER = ".stash-workspace-migration.json", STAGE_FORMAT = "stash-workspace-migration-v1";
const MEDIA_TOP = new Set(["uploads", "makes", "web-refs"]), UPLOAD_RE = /^uploads\/u_[a-f0-9]{32}\.(jpg|jpeg|png|webp|gif|avif|mp4|webm|mov)$/;
const STORE_RECORD = ".stash-store-migration.json", STORE_FORMAT = "stash-store-phase-v1";
const CANVAS_FILES = ["stash.db", "canvas.db"], CANVAS_RECORD = ".stash-canvas-migration.json", CANVAS_FORMAT = "stash-canvas-phase-v1";
const legacyName = /^project:([A-Za-z0-9_-]{1,128})(?::doc:([A-Za-z0-9-]{8,64}))?$/;
const pendingGeneration = "status IN ('initiated','in_progress')", pendingRender = "status IN ('queued','running')";

const digest = v => createHash("sha256").update(v).digest("hex");
const q = n => '"' + n.replaceAll('"', '""') + '"';
const names = db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const columns = (db, t) => db.prepare(`PRAGMA table_info(${q(t)})`).all().map(r => r.name);
const count = (db, t) => db.prepare(`SELECT count(*) AS n FROM ${q(t)}`).get().n;
const rows = (db, t, cols, exprs = cols.map(q)) =>
  db.prepare(`SELECT ${exprs.map((e, i) => e + " AS " + q(cols[i])).join(",")} FROM ${q(t)}`).all().map(r => JSON.stringify(cols.map(c => r[c]))).sort();
const sameFiles = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const migrationRow = (db, v) => db.prepare("SELECT * FROM schema_migrations WHERE version=?").get(v);
const phaseApplied = db => names(db).includes("schema_migrations") && Boolean(migrationRow(db, TABLES_PHASE_VERSION));
const markerFor = db => phaseApplied(db) && migrationRow(db, STORE_PHASE_VERSION);
const personalOwner = db => db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id=? AND role='owner' AND status='active'").get(personal)?.user_id;
const isPlainFile = p => { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink(); };
const isRealRegularFile = p => isPlainFile(p) && realpathSync(p) === p;
const assertFileHash = (p, hash, msg) => { if (!isRealRegularFile(p) || fileHash(p) !== hash) throw new Error(msg); };
const withDb = (db, fn) => { try { return fn(db); } finally { db.close(); } };
const withDbAsync = async (db, fn) => { try { return await fn(db); } finally { db.close(); } };
const inTx = (db, fn, fk = "ON") => {
  db.exec(`PRAGMA foreign_keys=${fk}; BEGIN IMMEDIATE`);
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  finally { if (fk !== "ON") db.exec("PRAGMA foreign_keys=ON"); }
};
function fileHash(path) {
  const fd = openSync(path, "r"), hash = createHash("sha256"), buf = Buffer.alloc(1024 * 1024);
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}

const contains = (parent, child) => { const rel = relative(parent, child); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };
const blocked = [join(homedir(), "projects/stash-house-v2/data"), join(homedir(), "projects/stash-house-v2/capture"), join(homedir(), "projects/clones/stash-library-data")];
if (process.env.STASH_DATA_HOME) blocked.push(resolve(process.env.STASH_DATA_HOME));

function safePath(path, kind) {
  if (!path || !isAbsolute(path) || resolve(path) !== path) throw new Error(`${kind} must be an explicit normalized absolute path`);
  const parent = kind === "receipt" ? dirname(path) : path;
  if (blocked.some(p => contains(p, path)) || realpathSync(parent) !== parent) throw new Error(`unsafe ${kind} path`);
  if (kind !== "receipt" && lstatSync(path).isSymbolicLink()) throw new Error(`unsafe ${kind} symlink`);
  if (kind === "receipt" && existsSync(path) && !isPlainFile(path)) throw new Error("unsafe receipt file");
  return path;
}
function receiptPath(outArg, roots, msg) {
  const out = outArg ? safePath(outArg, "receipt") : null;
  if (out && roots.filter(Boolean).some(r => contains(r, out))) throw new Error(msg);
  return out;
}
function databasePath(data) {
  safePath(data, "data");
  const path = join(data, "stash.db");
  if (!isRealRegularFile(path)) throw new Error("stash.db must be a regular file, not a symlink");
  return path;
}
function snapshotFiles(path) {
  const result = {};
  if (existsSync(path + "-journal")) throw new Error("stash.db has a rollback journal; freeze writers and finish the transaction");
  for (const suffix of FILE_SUFFIXES) {
    const file = path + suffix;
    try { if (!isRealRegularFile(file)) throw new Error("unsafe SQLite snapshot file"); }
    catch (error) { if (error.code === "ENOENT" && suffix) continue; throw error; }
    result["stash.db" + suffix] = fileHash(file);
  }
  return result;
}
function assertNoOpenHandles(path, pair = false) {
  const name = basename(path), databases = pair ? "stash.db and canvas.db" : name;
  const files = FILE_SUFFIXES.map(s => path + s).filter(existsSync);
  const found = spawnSync("lsof", ["-t", "--", ...files], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin` } });
  if (found.error || found.signal || (found.status !== 0 && !(found.status === 1 && !found.stdout.trim())))
    throw new Error(`cannot check for open handles on ${databases} (lsof failed for ${name}); refusing to replace it`);
  const holders = [...new Set(found.stdout.split("\n").map(l => l.trim()).filter(Boolean))].filter(pid => pid !== String(process.pid));
  if (holders.length) throw new Error(`${name} is open in another process (pid ${holders.join(", ")}); stop the web, sync and savee-sync services and close ${databases} before --apply`);
}
const assertFrozen = (path, expected) => { if (!sameFiles(snapshotFiles(path), expected)) throw new Error("source changed during migration; refusing to replace it"); };
function syncFile(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } catch (e) { if (e.code !== "EINVAL" || !lstatSync(path).isDirectory()) throw e; } finally { closeSync(fd); }
}
function receipt(path, body) {
  const temp = join(dirname(path), `.receipt-${randomUUID()}.tmp`);
  try { writeFileSync(temp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600, flag: "wx" }); renameSync(temp, path); }
  finally { if (existsSync(temp)) rmSync(temp); }
}
const durableRecord = (file, body) => { receipt(file, body); syncFile(file); syncFile(dirname(file)); };
const emit = (out, body, durable = false) => { if (out) (durable ? durableRecord : receipt)(out, body); console.log(JSON.stringify(body)); };
const originalPath = dir => join(dir, "original", "stash.db");
const stageMarker = (dir, marker) => receipt(join(dir, STAGE_MARKER), marker);
function stageFor(path) {
  const dir = mkdtempSync(join(dirname(path), STAGE_PREFIX));
  chmodSync(dir, 0o700);
  const marker = { format: STAGE_FORMAT, source: path, pid: process.pid, phase: "building" };
  stageMarker(dir, marker);
  return { dir, marker };
}
function openSnapshot(path, expected, dir) {
  mkdirSync(dir, { mode: 0o700 });
  const target = join(dir, "stash.db");
  for (const s of FILE_SUFFIXES) if (Object.hasOwn(expected, "stash.db" + s)) copyFileSync(path + s, target + s);
  assertFrozen(path, expected); assertFrozen(target, expected);
  const db = new DatabaseSync(target);
  try {
    if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy !== 0 || db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
      throw new Error("could not checkpoint the private snapshot");
    return db;
  } catch (e) { db.close(); throw e; }
}
const processExists = pid => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } };
function checkPrivateStage(dir) {
  if (!existsSync(dir)) return;
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || realpathSync(dir) !== dir) throw new Error("unexpected recovery stage");
}
function rollbackSwap(path, dir, marker) {
  const original = originalPath(dir), input = marker.inputFiles, current = fileHash(path);
  if (current === marker.outputHash) {
    if (fileHash(original) !== input["stash.db"]) throw new Error("migration rollback copy does not match input");
    renameSync(original, path);
  } else if (current !== input["stash.db"]) throw new Error("database changed after interrupted migration; retaining recovery folder");
  for (const s of FILE_SUFFIXES.slice(1)) {
    const key = "stash.db" + s;
    if (!Object.hasOwn(input, key)) continue;
    const from = original + s, to = path + s;
    if (existsSync(to)) { if (fileHash(to) !== input[key]) throw new Error("SQLite sidecar changed during recovery"); }
    else { if (fileHash(from) !== input[key]) throw new Error("SQLite sidecar rollback copy differs"); renameSync(from, to); }
  }
  assertFrozen(path, input);
}
function recoverStale(path) {
  const parent = dirname(path);
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(STAGE_PREFIX)) continue;
    const dir = join(parent, name), info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700) continue;
    let marker;
    try { const m = join(dir, STAGE_MARKER); if (!isPlainFile(m)) continue; marker = JSON.parse(readFileSync(m, "utf8")); } catch { continue; }
    if (marker?.format !== STAGE_FORMAT || marker.source !== path || !Number.isSafeInteger(marker.pid) || marker.pid <= 1 || !["building", "swapping"].includes(marker.phase)) continue;
    if (processExists(marker.pid)) throw new Error("another migration is still running");
    if (marker.phase === "swapping") {
      if (fileHash(path) === marker.outputHash) { if (!sameFiles(snapshotFiles(path), { "stash.db": marker.outputHash })) throw new Error("migration output changed; retaining recovery folder"); }
      else rollbackSwap(path, dir, marker);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
async function runWithSwap(path, inputFiles, stage, out, phase, syncStaged, fn) {
  let body, swapping, retainStage = false;
  const inputHash = inputFiles["stash.db"];
  try {
    const res = await fn(stage);
    body = res.body;
    assertFrozen(path, inputFiles);
    if (res.beforePath) assertFrozen(res.beforePath, res.beforeFiles);
    if (res.staged) {
      const original = originalPath(stage.dir);
      mkdirSync(dirname(original), { mode: 0o700 });
      copyFileSync(path, original);
      if (fileHash(original) !== inputHash) throw new Error("source changed while staging rollback copy");
      if (syncStaged) { chmodSync(res.staged, 0o600); syncFile(res.staged); syncFile(dirname(res.staged)); }
      assertFrozen(path, inputFiles); assertNoOpenHandles(path);
      swapping = { ...stage.marker, phase: "swapping", inputFiles, outputHash: body.outputHash };
      stageMarker(stage.dir, swapping);
      if (out) receipt(out, { ...body, status: "swapping" });
      for (const s of FILE_SUFFIXES.slice(1)) if (Object.hasOwn(inputFiles, "stash.db" + s)) renameSync(path + s, original + s);
      renameSync(res.staged, path);
    }
    emit(out, body);
  } catch (error) {
    if (swapping) {
      try { rollbackSwap(path, stage.dir, swapping); } catch (re) { retainStage = true; throw new Error("migration rollback requires recovery: " + re.message); }
      if (out && phase !== "tables") try { receipt(out, { ...body, status: "failed", outputFiles: inputFiles, outputHash: inputHash }); } catch { console.warn(`could not write ${phase} rollback receipt`); }
    }
    if (out && phase === "tables" && sameFiles(snapshotFiles(path), inputFiles))
      receipt(out, { phase: "tables", status: "failed", inputHash, outputHash: inputHash, inputFiles, outputFiles: inputFiles, ...(error.orphans ? { orphans: error.orphans } : {}) });
    throw error;
  } finally {
    if (!retainStage) try { rmSync(stage.dir, { recursive: true, force: true }); } catch { console.warn(`could not remove ${phase} staging directory`); }
  }
}
function integrity(db) {
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("SQLite integrity check failed");
  const checks = db.prepare("PRAGMA foreign_key_check").all();
  if (!checks.length) return;
  const orphans = checks.map(row => {
    const keys = db.prepare(`PRAGMA table_info(${q(row.table)})`).all().filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
    const primaryKey = keys.length && row.rowid !== null ? db.prepare(`SELECT ${keys.map(q).join(",")} FROM ${q(row.table)} WHERE rowid=?`).get(row.rowid) : {};
    return { table: row.table, rowid: row.rowid, parent: row.parent, foreignKey: row.fkid, keys: primaryKey };
  });
  throw Object.assign(new Error("foreign key check failed: " + JSON.stringify(orphans)), { orphans });
}

// ---------- tables phase ----------
const legacyProjection = (table, cols) => cols.map(c =>
  c === "claude_session" ? "NULL"
  : table === "generation_jobs" && c === "status" ? `CASE WHEN ${pendingGeneration} THEN 'failure' ELSE status END`
  : table === "generation_jobs" && c === "json" ? `CASE WHEN ${pendingGeneration} THEN json_set(json,'$.status','failure','$.errorCode','internal') ELSE json END`
  : table === "render_jobs" && c === "status" ? `CASE WHEN ${pendingRender} THEN 'failed' ELSE status END`
  : table === "render_jobs" && c === "error" ? `CASE WHEN ${pendingRender} THEN 'the server restarted during the render' ELSE error END`
  : q(c));

function legacyShape(db) {
  const actual = names(db);
  for (const t of tables) if (!actual.includes(t) || columns(db, t).includes("workspace_id")) throw new Error(`unsupported legacy table shape: ${t}`);
  for (const t of actual) if (!tables.includes(t) && !IDENTITY_TABLES.includes(t)) throw new Error(`unrecognized legacy table: ${t}`);
}
function rebuild(db, email) {
  legacyShape(db); integrity(db);
  inTx(db, () => {
    db.exec(IDENTITY_SCHEMA);
    const user = ensurePersonalOwnerRow(db, Date.now());
    const ids = db.prepare("SELECT email FROM identities WHERE user_id=?").all(user);
    if (ids.length && !ids.some(r => r.email.toLowerCase() === email)) throw new Error("configured owner email does not match the existing owner");
    for (const table of tables) {
      for (const idx of db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table)) db.exec(`DROP INDEX ${q(idx.name)}`);
      db.exec(`ALTER TABLE ${q(table)} RENAME TO ${q("legacy_" + table)}`);
    }
    db.exec(WORKSPACE_SCHEMA);
    for (const table of tables) {
      if (dropped.has(table)) continue;
      const old = "legacy_" + table, actor = TENANT_TABLES[table], oldCols = columns(db, old).filter(c => c !== actor);
      const newCols = ["workspace_id", actor, ...oldCols], targetCols = columns(db, table);
      if (newCols.length !== targetCols.length || newCols.some(c => !targetCols.includes(c))) throw new Error(`column mismatch: ${table}`);
      db.prepare(`INSERT INTO ${q(table)} (${newCols.map(q).join(",")}) SELECT ?,?,${legacyProjection(table, oldCols).join(",")} FROM ${q(old)}`).run(personal, user);
    }
    db.prepare("INSERT INTO retired_credential_usage SELECT ?,?,credential_id,day,bytes FROM legacy_credential_usage").run(personal, user);
    for (const table of tables) db.exec(`DROP TABLE ${q("legacy_" + table)}`);
    integrity(db);
  }, "OFF");
}
function compare(before, after, email) {
  legacyShape(before); integrity(before); integrity(after);
  const user = personalOwner(after);
  if (!user) throw new Error("owner missing after migration");
  const result = {};
  for (const table of tables) {
    const oldCount = count(before, table), newCount = count(after, table);
    if (dropped.has(table)) {
      if (newCount !== 0) throw new Error(`legacy grants survived in ${table}`);
      result[table] = { before: oldCount, after: newCount, dropped: oldCount };
      if (table === "credential_usage") {
        const cols = columns(before, table);
        if (!sameFiles(rows(before, table, cols), rows(after, "retired_credential_usage", cols))) throw new Error("credential usage history differs");
        result[table].archived = oldCount;
        if (after.prepare("SELECT 1 FROM retired_credential_usage WHERE workspace_id<>? OR user_id<>? LIMIT 1").get(personal, user)) throw new Error("historical usage scope differs");
      }
      continue;
    }
    const actor = TENANT_TABLES[table], oldCols = columns(before, table).filter(c => c !== actor);
    const a = rows(before, table, oldCols, legacyProjection(table, oldCols)), b = rows(after, table, oldCols);
    if (!sameFiles(a, b)) throw new Error(`payload/key mismatch: ${table}`);
    if (after.prepare(`SELECT 1 FROM ${q(table)} WHERE workspace_id<>? OR ${q(actor)}<>? LIMIT 1`).get(personal, user)) throw new Error(`scope mismatch: ${table}`);
    result[table] = { before: oldCount, after: newCount, rowsDigest: digest(JSON.stringify(a)) };
    if (table === "generation_jobs" || table === "render_jobs")
      result[table].interrupted = before.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table === "generation_jobs" ? pendingGeneration : pendingRender}`).get().n;
    if (table === "agent_conversations") result[table].clearedResumeHandles = before.prepare("SELECT count(*) AS n FROM agent_conversations WHERE claude_session IS NOT NULL").get().n;
  }
  if (after.prepare("SELECT 1 FROM agent_conversations WHERE claude_session IS NOT NULL LIMIT 1").get()) throw new Error("legacy resume handle survived");
  const marker = migrationRow(after, TABLES_PHASE_VERSION);
  if (marker && marker.owner_email !== email) throw new Error("owner email differs from migration");
  for (const t of IDENTITY_TABLES) {
    if (!names(before).includes(t)) continue;
    const cols = columns(before, t), actual = new Set(rows(after, t, cols));
    if (rows(before, t, cols).some(r => !actual.has(r))) throw new Error(`existing identity data changed: ${t}`);
  }
  if (marker && marker.receipt_digest !== digest(JSON.stringify(result))) throw new Error("migration receipt digest mismatch");
  return result;
}
async function tablesPhase(args) {
  let email = args["owner-email"]?.trim().toLowerCase();
  if ((!args.verify || args["owner-provider"] || email) && (args["owner-provider"] !== "google" || !email || !/^[^\s@]+@[^\s@]+$/.test(email)))
    throw new Error("provide --owner-provider google --owner-email");
  const path = databasePath(args.data), out = receiptPath(args.receipt, [args.data, args.before], "receipt must be outside the data and before directories");
  if (args.apply) { assertNoOpenHandles(path); recoverStale(path); }
  const inputFiles = snapshotFiles(path), inputHash = inputFiles["stash.db"];
  await runWithSwap(path, inputFiles, stageFor(path), out, "tables", false, stage =>
    withDbAsync(openSnapshot(path, inputFiles, join(stage.dir, "source")), async source => {
      integrity(source);
      if (args.verify) {
        if (!args.before) throw new Error("--verify requires --before");
        const beforePath = databasePath(args.before);
        if (beforePath === path) throw new Error("--before must be a separate snapshot");
        const beforeFiles = snapshotFiles(beforePath);
        const body = withDb(openSnapshot(beforePath, beforeFiles, join(stage.dir, "before")), before => {
          if (!phaseApplied(source)) throw new Error("tables phase not applied");
          email ??= migrationRow(source, TABLES_PHASE_VERSION).owner_email;
          return { phase: "tables", status: "verified", inputHash: beforeFiles["stash.db"], outputHash: inputHash, inputFiles: beforeFiles, outputFiles: inputFiles, tables: compare(before, source, email) };
        });
        return { body, beforePath, beforeFiles };
      }
      if (phaseApplied(source)) {
        if (migrationRow(source, TABLES_PHASE_VERSION).owner_email !== email) throw new Error("owner email differs from migration");
        return { body: { phase: "tables", status: "already-applied", inputHash, outputHash: inputHash, inputFiles, outputFiles: inputFiles } };
      }
      const staged = join(stage.dir, "stash.db");
      await backup(source, staged);
      const body = withDb(new DatabaseSync(staged), target => {
        target.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;");
        rebuild(target, email);
        const manifest = compare(source, target, email);
        target.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(TABLES_PHASE_VERSION, new Date().toISOString(), digest(JSON.stringify(manifest)), email);
        target.exec("VACUUM"); integrity(target);
        return { phase: "tables", status: args["dry-run"] ? "dry-run" : "applied", inputHash, inputFiles, tables: manifest };
      });
      chmodSync(staged, 0o600);
      body.outputFiles = args["dry-run"] ? inputFiles : snapshotFiles(staged);
      body.outputHash = body.outputFiles["stash.db"];
      return { body, staged: args.apply ? staged : null };
    }));
}

// ---------- store phase ----------
function mediaManifest(root, legacy = false, ownedStage = null) {
  const entries = {};
  (function walk(dir, prefix) {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && legacy && name === "workspaces") continue;
      if (!prefix && ownedStage && name === ownedStage) { checkPrivateStage(join(root, name)); continue; }
      if (!prefix && !MEDIA_TOP.has(name)) throw new Error("unknown media layout: " + name);
      if (/[\\%\x00-\x1f]/.test(name)) throw new Error("unsafe media name");
      const rel = prefix ? prefix + "/" + name : name, file = join(dir, name), info = lstatSync(file);
      if (info.isSymbolicLink() || realpathSync(file) !== file) throw new Error("media links refused: " + rel);
      if (info.isDirectory()) { entries[rel] = { dir: true }; walk(file, rel); }
      else if (info.isFile() && prefix) entries[rel] = { bytes: info.size, sha256: fileHash(file), mtime: info.mtimeMs };
      else throw new Error("unknown media entry: " + rel);
    }
  })(root, "");
  return entries;
}
const treeEqual = (a, b) => {
  const norm = x => Object.fromEntries(Object.entries(x).map(([p, v]) => [p, v.dir ? { dir: true } : { bytes: v.bytes, sha256: v.sha256 }]));
  return sameFiles(norm(a), norm(b));
};
function copyMedia(source, dest, manifest) {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const [rel, e] of Object.entries(manifest)) {
    const target = join(dest, rel);
    if (e.dir) mkdirSync(target, { mode: 0o700 }); else { copyFileSync(join(source, rel), target); syncFile(target); }
  }
  if (!treeEqual(mediaManifest(dest), manifest)) throw new Error("staged media differs");
  for (const [rel, e] of Object.entries(manifest).reverse()) if (e.dir) syncFile(join(dest, rel));
  syncFile(dest); syncFile(dirname(dest));
}
const checkSpace = (path, bytes) => { const s = statfsSync(path, { bigint: true }); if (s.bavail * s.bsize < BigInt(Math.ceil(bytes))) throw new Error("not enough free space for migration"); };
const storeStages = r => ({ db: join(dirname(r.path), ".store-db-" + r.id), media: join(r.store, ".store-media-" + r.id) });
function readStoreRecord(file, path, store) {
  if (!existsSync(file)) return null;
  if (!isPlainFile(file)) throw new Error("unsafe store recovery record");
  const r = JSON.parse(readFileSync(file, "utf8"));
  if (r.format !== STORE_FORMAT || r.path !== path || r.store !== store || !/^[a-f0-9-]{36}$/.test(r.id) ||
    !["building", "publishing", "swapping", "complete"].includes(r.state) || !Number.isSafeInteger(r.pid))
    throw new Error("unknown store recovery record or mismatched roots");
  return r;
}
function assertNoUnmatchedStoreStages(data, store, record) {
  const owned = new Set(record ? Object.values(storeStages(record)) : []);
  const unmatched = [...new Set([data, store])].flatMap(r => readdirSync(r).filter(n => n.startsWith(".store-db-") || n.startsWith(".store-media-")).map(n => join(r, n)).filter(p => !owned.has(p))).sort();
  if (unmatched.length) throw new Error("unmatched store staging (nothing removed): " + JSON.stringify(unmatched) +
    "; keep all writers stopped, confirm no migration is running, inspect and move the named entries to a recovery directory outside --data and --store, then rerun the same --apply command");
}
function checkPublished(store, manifest, markerDigest) {
  const ws = join(store, "workspaces"), dest = join(ws, "personal"), layout = join(ws, ".stash-store-layout");
  if (!existsSync(dest) || lstatSync(ws).isSymbolicLink() || lstatSync(dest).isSymbolicLink() ||
    readdirSync(ws).sort().join(",") !== ".stash-store-layout,personal" || !treeEqual(mediaManifest(dest), manifest) ||
    !lstatSync(layout).isFile() || readFileSync(layout, "utf8") !== markerDigest) throw new Error("published workspace tree differs");
}
const rowManifests = db => Object.fromEntries(names(db).filter(t => !["uploads", "web_ref_sets", "schema_migrations"].includes(t)).map(t => [t, { count: count(db, t), digest: digest(JSON.stringify(rows(db, t, columns(db, t)))) }]));
function buildStoreRegistry(db, manifest, legacyRoot) {
  if (!phaseApplied(db) || markerFor(db)) throw new Error("store phase requires tables-only database");
  if (count(db, "uploads")) throw new Error("unexpected pre-store upload registry");
  if (db.prepare("SELECT id FROM workspaces WHERE id<>'personal' LIMIT 1").get()) throw new Error("nonpersonal workspace exists before store phase");
  const actor = personalOwner(db);
  if (!actor) throw new Error("personal owner missing");
  db.exec(MEDIA_SCHEMA);
  let uploads = 0, sets = 0;
  for (const [rel, e] of Object.entries(manifest)) {
    if (e.dir) continue;
    if (rel.startsWith("uploads/")) {
      if (!UPLOAD_RE.test(rel)) throw new Error("unknown upload layout: " + rel);
      db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(personal, rel.slice(8), rel, actor, /\.(mp4|webm|mov)$/.test(rel) ? "video" : "image", e.bytes, new Date(e.mtime).toISOString(), "ready");
      uploads++;
    } else if (/^web-refs\/wr_[a-f0-9]{16}\.json$/.test(rel)) {
      const f = JSON.parse(readFileSync(join(legacyRoot, rel), "utf8"));
      if (f.id !== rel.slice(9, -5) || !Number.isFinite(Date.parse(f.createdAt))) throw new Error("bad web-reference set");
      db.prepare("INSERT INTO web_ref_sets VALUES (?,?,?,?)").run(personal, actor, f.id, f.createdAt); sets++;
    }
  }
  const refs = new Set();
  const visit = v => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    if (v.root === "store") {
      if (typeof v.path !== "string" || v.path.split("/").some(p => !p || p === "." || p === ".." || /[\\%\x00-\x1f]/.test(p))) throw new Error("unsafe stored media reference");
      refs.add(v.path);
    }
    Object.values(v).forEach(visit);
  };
  for (const [t, cols] of [["items", "json"], ["makes", "json"], ["make_versions", "json"], ["generation_jobs", "json"], ["agent_messages", "events,context"]])
    for (const r of db.prepare(`SELECT ${cols} FROM ${t}`).all()) for (const v of Object.values(r)) if (v !== null) visit(JSON.parse(v));
  return { uploads, sets, references: refs.size, missingReferences: [...refs].filter(p => !manifest[p] || manifest[p].dir).sort() };
}
function finishStore(record, file) {
  durableRecord(file, { ...record, state: "complete" }); record.state = "complete";
  try { for (const dir of Object.values(storeStages(record))) { checkPrivateStage(dir); rmSync(dir, { recursive: true, force: true }); } }
  catch { console.warn("store migration completed; private staging cleanup deferred"); }
}
function rollbackStore(record, file) {
  const dirs = storeStages(record), destination = join(record.store, "workspaces");
  for (const dir of Object.values(dirs)) checkPrivateStage(dir);
  if (record.state === "swapping") rollbackSwap(record.path, dirs.db, record); else assertFrozen(record.path, record.inputFiles);
  if (!treeEqual(mediaManifest(record.store, true, basename(dirs.media)), record.media)) throw new Error("legacy media changed; retaining recovery");
  if (existsSync(destination)) {
    if (record.state === "building") throw new Error("unknown published content; retaining recovery");
    checkPublished(record.store, record.media, record.markerDigest); rmSync(destination, { recursive: true });
  }
  for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
  rmSync(file);
}
function checkComplete(record, path, store) {
  assertFrozen(path, { "stash.db": record.outputHash });
  if (!treeEqual(mediaManifest(store, true), record.media)) throw new Error("legacy media differs");
  checkPublished(store, record.media, record.markerDigest);
  withDb(new DatabaseSync(path, { readOnly: true }), db => {
    integrity(db);
    if (markerFor(db)?.receipt_digest !== record.markerDigest || !sameFiles(rowManifests(db), record.rows)) throw new Error("store marker or row manifest differs");
    if (count(db, "uploads") !== record.registry.uploads || count(db, "web_ref_sets") !== record.registry.sets) throw new Error("registry count differs");
  });
}
async function storePhase(args) {
  const path = databasePath(args.data), store = safePath(args.store ?? join(args.data, "store"), "store");
  if (!lstatSync(store).isDirectory() || contains(store, path) || store === args.data) throw new Error("unsafe or mismatched store root");
  const file = join(args.data, STORE_RECORD), destination = join(store, "workspaces");
  const out = receiptPath(args.receipt, [args.data, store, args.before], "receipt inside migration roots");
  if (args.apply) assertNoOpenHandles(path);
  let record = readStoreRecord(file, path, store);
  if (args.apply) assertNoUnmatchedStoreStages(args.data, store, record);
  if (record && record.state !== "complete") {
    if (!args.apply) throw new Error("interrupted store migration; apply required for recovery");
    if (processExists(record.pid)) throw new Error("another store migration is still running");
    if (record.state === "swapping" && fileHash(path) === record.outputHash) { checkComplete(record, path, store); finishStore(record, file); }
    else { rollbackStore(record, file); record = null; }
  }
  if (record) {
    checkComplete(record, path, store);
    if (args.apply) for (const dir of Object.values(storeStages(record))) { checkPrivateStage(dir); rmSync(dir, { recursive: true, force: true }); }
    if (args.verify) {
      const before = databasePath(args.before), beforeStore = safePath(join(args.before, "store"), "before store");
      if (before === path || beforeStore === store || !sameFiles(snapshotFiles(before), record.inputFiles) || !treeEqual(mediaManifest(beforeStore), record.media)) throw new Error("before snapshot differs");
    }
    return emit(out, { phase: "store", status: args.verify ? "verified" : "already-applied", inputFiles: record.inputFiles, outputHash: record.outputHash, registry: record.registry, mediaEntries: Object.keys(record.media).length });
  }
  if (args.verify || existsSync(destination)) throw new Error("no verified store publication; unknown or partial destination");
  const inputFiles = snapshotFiles(path), media = mediaManifest(store);
  const bytes = Object.values(media).reduce((n, v) => n + (v.bytes ?? 0), 0), dbBytes = Object.keys(inputFiles).reduce((n, k) => n + lstatSync(join(args.data, k)).size, 0);
  let previewRoot = null;
  if (args.apply) {
    checkSpace(store, bytes + 16 * 1024 * 1024);
    checkSpace(args.data, dbBytes * 4 + (lstatSync(store).dev === lstatSync(args.data).dev ? bytes : 0) + 16 * 1024 * 1024);
  } else {
    const temp = safePath(realpathSync(tmpdir()), "dry-run temp root");
    if (contains(args.data, temp) || contains(store, temp) || lstatSync(temp).dev !== lstatSync(args.data).dev)
      throw new Error("set TMPDIR to a private staging location on the data volume outside --data and --store");
    checkSpace(temp, dbBytes * 4 + bytes + 16 * 1024 * 1024);
    previewRoot = mkdtempSync(join(temp, "stash-store-dry-run-"));
  }
  record = { format: STORE_FORMAT, id: randomUUID(), path, store, pid: process.pid, state: "building", inputFiles, media };
  const dirs = previewRoot ? { db: join(previewRoot, "db"), media: join(previewRoot, "media") } : storeStages(record);
  let source, target;
  try {
    if (args.apply) durableRecord(file, record);
    mkdirSync(dirs.db, { mode: 0o700 }); mkdirSync(dirs.media, { mode: 0o700 });
    source = openSnapshot(path, inputFiles, join(dirs.db, "source"));
    if (!phaseApplied(source) || markerFor(source)) throw new Error("store phase requires tables marker and no store marker");
    integrity(source); record.rows = rowManifests(source);
    const staged = join(dirs.db, "stash.db");
    await backup(source, staged); source.close(); source = null;
    copyMedia(store, join(dirs.media, "personal"), media);
    target = new DatabaseSync(staged); target.exec("PRAGMA journal_mode=DELETE;PRAGMA foreign_keys=ON");
    record.registry = buildStoreRegistry(target, media, store);
    if (!sameFiles(rowManifests(target), record.rows)) throw new Error("tenant rows changed");
    record.markerDigest = digest(JSON.stringify({ inputFiles, media, registry: record.registry, rows: record.rows }));
    const layoutFile = join(dirs.media, ".stash-store-layout");
    writeFileSync(layoutFile, record.markerDigest, { flag: "wx", mode: 0o600 }); syncFile(layoutFile); syncFile(dirs.media);
    target.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(STORE_PHASE_VERSION, new Date().toISOString(), record.markerDigest, migrationRow(target, TABLES_PHASE_VERSION).owner_email);
    integrity(target); target.close(); target = null; chmodSync(staged, 0o600); syncFile(staged);
    record.outputHash = fileHash(staged); assertFrozen(path, inputFiles);
    if (!treeEqual(mediaManifest(store, false, args.apply ? basename(dirs.media) : null), media)) throw new Error("legacy media changed during staging");
    const body = { phase: "store", status: args.apply ? "applied" : "dry-run", inputFiles, outputHash: record.outputHash, registry: record.registry, mediaEntries: Object.keys(media).length };
    if (!args.apply) return emit(out, body);
    assertNoOpenHandles(path); record.state = "publishing"; durableRecord(file, record);
    renameSync(dirs.media, destination); syncFile(store);
    checkPublished(store, media, record.markerDigest); assertFrozen(path, inputFiles); assertNoOpenHandles(path);
    if (!treeEqual(mediaManifest(store, true), media)) throw new Error("legacy media changed before commit");
    const original = originalPath(dirs.db);
    mkdirSync(dirname(original), { mode: 0o700 }); copyFileSync(path, original); syncFile(original);
    if (fileHash(original) !== inputFiles["stash.db"]) throw new Error("rollback copy differs");
    record.state = "swapping"; durableRecord(file, record);
    for (const s of FILE_SUFFIXES.slice(1)) if (Object.hasOwn(inputFiles, "stash.db" + s)) renameSync(path + s, original + s);
    renameSync(staged, path); syncFile(args.data); checkComplete(record, path, store);
    if (out) receipt(out, body);
    finishStore(record, file); console.log(JSON.stringify(body));
  } catch (error) {
    source?.close(); target?.close();
    if (args.apply && record.state !== "complete") {
      try { rollbackStore(record, file); } catch (rec) { throw new Error("store recovery required: " + rec.message); }
      if (out) try { receipt(out, { phase: "store", status: "failed", inputFiles, outputHash: inputFiles["stash.db"] }); } catch {}
    }
    throw error;
  } finally { if (previewRoot) rmSync(previewRoot, { recursive: true, force: true }); }
}

// ---------- canvas phase ----------
function offlineCanvasPaths(root) {
  safePath(root, "data");
  return Object.fromEntries(CANVAS_FILES.map(name => {
    const p = join(root, name);
    if (!isRealRegularFile(p)) throw new Error("invalid " + name);
    if (["-wal", "-shm", "-journal"].some(s => existsSync(p + s))) throw new Error(name + " has sidecars; checkpoint and close both databases");
    assertNoOpenHandles(p, true);
    return [name, p];
  }));
}
const offlineCanvasPair = root => Object.fromEntries(Object.entries(offlineCanvasPaths(root)).map(([n, p]) => [n, fileHash(p)]));
const openFrozenCanvas = path => { const u = pathToFileURL(path); u.searchParams.set("immutable", "1"); return new DatabaseSync(u, { readOnly: true }); };
const canvasRows = db => db.prepare("SELECT seq,name,data,created_at FROM doc_updates ORDER BY seq").all();
function legacyDocuments(db) {
  const groups = new Map();
  for (const row of canvasRows(db)) {
    const m = legacyName.exec(row.name);
    if (!m || m[0] !== row.name) throw new Error("unexpected legacy document name");
    let g = groups.get(row.name);
    if (!g) groups.set(row.name, g = { name: "workspace:personal:" + row.name, canvasId: m[1], guid: m[2] ?? null, rows: [] });
    g.rows.push(row);
  }
  const orphans = [...groups.values()].filter(g => g.guid && !groups.has("project:" + g.canvasId)).map(g => ({ subdoc: g.name, canvasId: g.canvasId }));
  if (orphans.length) throw Object.assign(new Error("orphan subdocuments"), { orphans });
  return [...groups.values()];
}
const stashManifest = db => Object.fromEntries(names(db).filter(t => !["canvases", "canvas_subdocs", "sync_grants", "agent_runs", "schema_migrations"].includes(t))
  .map(t => [t, { rows: rows(db, t, columns(db, t)), keys: t === "makes" ? null : db.prepare(`PRAGMA foreign_key_list(${q(t)})`).all() }]));
const schemaManifest = db => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name").all()
  .filter(r => !(r.type === "table" && r.name === "makes") && !r.name.startsWith("sync_grants") && !r.name.startsWith("agent_runs"));
function rebuildMakesFk(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='makes'").get().sql;
  const start = sql.indexOf("("), end = sql.lastIndexOf(")"), cols = columns(db, "makes").map(q).join(",");
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='makes' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
  inTx(db, () => {
    db.exec("CREATE TABLE makes_canvas_phase " + sql.slice(start, end) + ", FOREIGN KEY(workspace_id,canvas_id) REFERENCES canvases(workspace_id,id)" + sql.slice(end));
    db.exec(`INSERT INTO makes_canvas_phase(${cols}) SELECT ${cols} FROM makes; DROP TABLE makes; ALTER TABLE makes_canvas_phase RENAME TO makes;`);
    for (const idx of indexes) db.exec(idx.sql);
  }, "OFF");
}
function verifyCanvasPair(oldStash, oldCanvas, newStash, newCanvas) {
  requireRunAuthorityShape(newStash);
  for (const db of [oldStash, oldCanvas, newStash, newCanvas]) integrity(db);
  const docs = legacyDocuments(oldCanvas), before = canvasRows(oldCanvas), after = canvasRows(newCanvas);
  if (before.length !== after.length) throw new Error("canvas row count differs");
  const scoped = newCanvas.prepare("SELECT workspace_id,canvas_id,subdoc_guid FROM doc_updates WHERE seq=?");
  for (let i = 0; i < before.length; i++) {
    const a = before[i], b = after[i], m = legacyName.exec(a.name), c = scoped.get(a.seq);
    if (a.seq !== b.seq || a.created_at !== b.created_at || "workspace:personal:" + a.name !== b.name ||
      !Buffer.from(a.data).equals(Buffer.from(b.data)) || c.workspace_id !== "personal" || c.canvas_id !== m[1] || c.subdoc_guid !== (m[2] ?? null))
      throw new Error("canvas row differs");
  }
  for (const doc of docs) {
    if (!Buffer.from(canvasMigrationState(doc.rows.map(r => r.data)).merged).equals(Buffer.from(canvasMigrationState(after.filter(r => r.name === doc.name).map(r => r.data)).merged))) throw new Error("merged document differs");
    if (!newStash.prepare("SELECT 1 FROM canvases WHERE workspace_id='personal' AND id=? AND deleted_at IS NULL").get(doc.canvasId) ||
      (doc.guid && !newStash.prepare("SELECT 1 FROM canvas_subdocs WHERE workspace_id='personal' AND canvas_id=? AND guid=?").get(doc.canvasId, doc.guid)))
      throw new Error("missing document registry");
  }
  if (!sameFiles(stashManifest(oldStash), stashManifest(newStash)) || !sameFiles(schemaManifest(oldStash), schemaManifest(newStash))) throw new Error("unrelated stash rows or schema changed");
  if (!sameFiles(oldStash.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), newStash.prepare("SELECT * FROM schema_migrations WHERE version<>? ORDER BY version").all(CANVAS_PHASE_VERSION))) throw new Error("earlier markers changed");
  const fk = newStash.prepare("PRAGMA foreign_key_list(makes)").all(), fkTuple = r => [r.table, r.from, r.to, r.on_update, r.on_delete];
  if (!fk.some(r => r.table === "canvases" && r.from === "workspace_id" && r.to === "workspace_id") || !fk.some(r => r.table === "canvases" && r.from === "canvas_id" && r.to === "id")) throw new Error("makes canvas FK missing");
  if (!sameFiles(oldStash.prepare("PRAGMA foreign_key_list(makes)").all().map(fkTuple), fk.filter(r => r.table !== "canvases").map(fkTuple))) throw new Error("unrelated makes foreign keys changed");
  return { rows: before.length, documents: docs.length, roots: docs.filter(g => !g.guid).length, subdocs: docs.filter(g => g.guid).length };
}
function buildCanvasPair(oldStash, oldCanvas, newStash, newCanvas) {
  if (!markerFor(oldStash) || migrationRow(oldStash, CANVAS_PHASE_VERSION)) throw new Error("canvas phase requires tables and store markers, no canvas marker");
  const owner = personalOwner(oldStash);
  if (!owner) throw new Error("personal owner missing");
  const docs = legacyDocuments(oldCanvas), roots = new Set(docs.filter(g => !g.guid).map(g => g.canvasId));
  const orphans = oldStash.prepare("SELECT workspace_id,id,canvas_id FROM makes").all().filter(m => m.workspace_id !== "personal" || !roots.has(m.canvas_id));
  if (orphans.length) throw Object.assign(new Error("orphan makes"), { orphans });
  newCanvas.exec(CANVAS_UPDATE_SCHEMA);
  const ins = newCanvas.prepare("INSERT INTO doc_updates(seq,name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,'personal',?,?,?,?)");
  for (const doc of docs) for (const r of doc.rows) ins.run(r.seq, doc.name, doc.canvasId, doc.guid, r.data, r.created_at);
  const oldSeq = oldCanvas.prepare("SELECT seq FROM sqlite_sequence WHERE name='doc_updates'").get()?.seq;
  if (oldSeq !== undefined) newCanvas.prepare("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='doc_updates'").run(oldSeq);
  const time = new Date().toISOString();
  newStash.exec("PRAGMA foreign_keys=ON");
  for (const doc of docs.filter(d => !d.guid))
    newStash.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES ('personal',?,?,?,?) ON CONFLICT DO NOTHING").run(doc.canvasId, canvasMigrationState(doc.rows.map(r => r.data)).title ?? doc.canvasId, owner, time);
  for (const doc of docs.filter(d => d.guid)) newStash.prepare("INSERT INTO canvas_subdocs VALUES ('personal',?,?) ON CONFLICT DO NOTHING").run(doc.canvasId, doc.guid);
  rebuildMakesFk(newStash); newStash.exec(SYNC_GRANT_SCHEMA);
  return verifyCanvasPair(oldStash, oldCanvas, newStash, newCanvas);
}
function assertCanvasStages(root, record) {
  const known = new Set(record ? [basename(record.stage), ...Object.values(record.backups).map(p => basename(p))] : []);
  const unmatched = readdirSync(root).filter(n => (n.startsWith(".canvas-phase-") || /^(stash|canvas)\.db\.legacy-/.test(n)) && !known.has(n));
  if (unmatched.length) throw new Error("unknown canvas migration artifacts; retaining originals: " + JSON.stringify(unmatched));
}
function canvasRecovery(root, file, record, args, out) {
  if (record.format !== CANVAS_FORMAT || record.root !== root || !/^\d{8}T\d{6}-[a-f0-9-]{36}$/.test(record.id) ||
    !["publishing", "complete"].includes(record.state) || !Number.isSafeInteger(record.pid)) throw new Error("unknown canvas recovery record");
  if (record.state === "publishing" && record.pid !== process.pid && processExists(record.pid)) throw new Error("another canvas migration is running");
  const stage = join(root, ".canvas-phase-" + record.id), backups = Object.fromEntries(CANVAS_FILES.map(n => [n, join(root, n + ".legacy-" + record.id)]));
  if (!sameFiles(backups, record.backups) || record.stage !== stage) throw new Error("canvas recovery paths differ");
  try {
    assertCanvasStages(root, record);
    const paths = offlineCanvasPaths(root);
    if (args.apply && record.state === "complete" && withDb(openFrozenCanvas(paths["stash.db"]), s => { requireRunAuthorityShape(s); return migrationRow(s, CANVAS_PHASE_VERSION); }))
      return emit(out, { phase: "canvas", status: "already-applied", message: "already migrated", input: record.input, output: record.output, backups, registry: record.registry }, true);
    const current = Object.fromEntries(Object.entries(paths).map(([n, p]) => [n, fileHash(p)]));
    if (args.before && !sameFiles(offlineCanvasPair(args.before), record.input)) throw new Error("explicit before snapshot differs from recorded originals");
    for (const n of CANVAS_FILES) {
      assertFileHash(backups[n], record.input[n], "canvas recovery original differs");
      if (current[n] !== record.input[n] && current[n] !== record.output[n]) throw new Error("canvas recovery file changed; retaining originals");
    }
    const pending = CANVAS_FILES.filter(n => current[n] !== record.output[n]);
    if (record.state === "complete" && pending.length) throw new Error("completed canvas output changed");
    if (pending.length && !args.apply) throw new Error("canvas publication interrupted; re-run --apply offline");
    if (pending.length) {
      checkPrivateStage(stage);
      for (const n of pending) assertFileHash(join(stage, n), record.output[n], "canvas staged file changed; retaining originals");
      withDb(openFrozenCanvas(pending.includes("stash.db") ? join(stage, "stash.db") : join(root, "stash.db")), requireRunAuthorityShape);
      for (const n of ["canvas.db", "stash.db"]) {
        if (!pending.includes(n)) continue;
        renameSync(join(stage, n), join(root, n)); syncFile(root);
        if (n === "canvas.db" && args["interrupt-at"] === "between") process.exit(75);
      }
    }
    if (args["interrupt-at"] === "after-publish") process.exit(75);
    if (!sameFiles(offlineCanvasPair(root), record.output)) throw new Error("published canvas pair differs");
    const dbs = [backups["stash.db"], backups["canvas.db"], join(root, "stash.db"), join(root, "canvas.db")].map(openFrozenCanvas);
    try { if (!sameFiles(verifyCanvasPair(...dbs), record.registry) || !migrationRow(dbs[2], CANVAS_PHASE_VERSION)) throw new Error("canvas publication verification differs"); }
    finally { for (const db of dbs) db.close(); }
    if (!sameFiles(offlineCanvasPair(root), record.output)) throw new Error("published canvas pair changed during verification");
    const status = args.verify ? "verified" : record.state === "complete" ? "already-applied" : args.apply ? "applied" : "dry-run";
    if (record.state !== "complete" && (args.apply || args.verify)) {
      record.state = "complete"; durableRecord(file, record);
      if (existsSync(stage)) { checkPrivateStage(stage); rmSync(stage, { recursive: true, force: true }); syncFile(root); }
    }
    emit(out, { phase: "canvas", status, input: record.input, output: record.output, backups, registry: record.registry }, true);
  } catch (error) {
    throw new Error([
      error.message, "Manual restore (only if rollback is intended; keep any newer edits separately):",
      "1. Stop all writers and close/checkpoint both databases; ensure no SQLite sidecars remain.",
      ...CANVAS_FILES.map(n => `2. Verify ${backups[n]} is a regular file with recorded SHA-256 ${record.input[n]}.`),
      `3. Create a new recovery directory outside ${root}; move the current stash.db and canvas.db, ${file}, and the staging directory ${stage} (if present) into it, preserving them.`,
      ...CANVAS_FILES.map(n => `4. Copy ${backups[n]} to ${join(root, n)} without overwriting any existing file; then move that legacy backup into the recovery directory.`),
      "5. Verify the restored pair against the recorded input hashes before restarting or retrying migration.",
    ].join("\n"));
  }
}
async function canvasPhase(args) {
  if (args.store) throw new Error("canvas phase does not modify the store");
  if (args["interrupt-at"] && (!args.apply || !["before-swap", "between", "after-publish"].includes(args["interrupt-at"]))) throw new Error("invalid canvas interruption point");
  const root = safePath(args.data, "data"), mediaRoot = process.env.STASH_STORE_MEDIA ? resolve(process.env.STASH_STORE_MEDIA) : null;
  const out = receiptPath(args.receipt, [root, mediaRoot, args.before], "receipt must be outside data, store and before roots");
  const file = join(root, CANVAS_RECORD);
  if (existsSync(file)) {
    if (!isPlainFile(file)) throw new Error("unsafe canvas recovery record");
    return canvasRecovery(root, file, JSON.parse(readFileSync(file, "utf8")), args, out);
  }
  assertCanvasStages(root, null);
  if (args.verify) throw new Error("canvas verification requires publication record");
  if (args.before) throw new Error("--before only verifies against a recorded canvas publication");
  const input = offlineCanvasPair(root), id = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "-" + randomUUID(), tempRoot = realpathSync(tmpdir());
  if (!args.apply && (contains(root, tempRoot) || (mediaRoot && contains(mediaRoot, tempRoot)) || lstatSync(tempRoot).dev !== lstatSync(root).dev))
    throw new Error("set TMPDIR on data volume outside the data root");
  const stage = args.apply ? join(root, ".canvas-phase-" + id) : mkdtempSync(join(tempRoot, "stash-canvas-dry-run-"));
  if (args.apply) mkdirSync(stage, { mode: 0o700 });
  let publishing = false, oldStash, oldCanvas, newStash, newCanvas;
  try {
    oldStash = openSnapshot(join(root, "stash.db"), { "stash.db": input["stash.db"] }, join(stage, "old-stash"));
    oldCanvas = openSnapshot(join(root, "canvas.db"), { "stash.db": input["canvas.db"] }, join(stage, "old-canvas"));
    integrity(oldStash); integrity(oldCanvas);
    await backup(oldStash, join(stage, "stash.db"));
    newStash = new DatabaseSync(join(stage, "stash.db")); newStash.exec("PRAGMA journal_mode=DELETE;");
    newCanvas = new DatabaseSync(join(stage, "canvas.db"));
    const registry = buildCanvasPair(oldStash, oldCanvas, newStash, newCanvas);
    newStash.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(CANVAS_PHASE_VERSION, new Date().toISOString(), digest(JSON.stringify({ input, registry })), migrationRow(newStash, TABLES_PHASE_VERSION).owner_email);
    verifyCanvasPair(oldStash, oldCanvas, newStash, newCanvas);
    for (const db of [oldStash, oldCanvas, newStash, newCanvas]) db.close();
    oldStash = oldCanvas = newStash = newCanvas = null;
    if (!sameFiles(offlineCanvasPair(root), input)) throw new Error("canvas inputs changed");
    const output = Object.fromEntries(CANVAS_FILES.map(n => { chmodSync(join(stage, n), 0o600); syncFile(join(stage, n)); return [n, fileHash(join(stage, n))]; }));
    if (!args.apply) return emit(out, { phase: "canvas", status: "dry-run", input, output, registry });
    for (const n of CANVAS_FILES) {
      const orig = join(root, n + ".legacy-" + id);
      copyFileSync(join(root, n), orig, 1); chmodSync(orig, 0o600); syncFile(orig);
      if (fileHash(orig) !== input[n]) throw new Error("canvas original copy differs");
    }
    syncFile(stage); syncFile(root);
    if (!sameFiles(offlineCanvasPair(root), input)) throw new Error("canvas inputs changed before publication");
    const record = { format: CANVAS_FORMAT, state: "publishing", root, id, pid: process.pid, input, output, registry, stage, backups: Object.fromEntries(CANVAS_FILES.map(n => [n, join(root, n + ".legacy-" + id)])) };
    durableRecord(file, record); publishing = true;
    if (args["interrupt-at"] === "before-swap") process.exit(75);
    return canvasRecovery(root, file, record, args, out);
  } catch (error) {
    if (out && !publishing) receipt(out, { phase: "canvas", status: "failed", input, orphans: error.orphans ?? [] });
    throw error;
  } finally {
    for (const db of [oldStash, oldCanvas, newStash, newCanvas]) db?.close();
    if (!publishing) rmSync(stage, { recursive: true, force: true });
  }
}

// ---------- generation-follow / generation-approval / item-insights / inspiration / restyle phases ----------
async function generationSchemaPhase(args) {
  const phase = args.phase;
  const [version, receiptDigest, applySchema, verifySchema, after] = {
    "generation-follow": [GENERATION_FOLLOW_VERSION, GENERATION_FOLLOW_DIGEST, applyGenerationFollowSchema, verifyGenerationFollowSchema, []],
    "generation-approval": [GENERATION_APPROVAL_VERSION, GENERATION_APPROVAL_DIGEST, applyGenerationApprovalSchema, verifyGenerationApprovalSchema, [GENERATION_FOLLOW_VERSION]],
    // Additive: a table for derived insights plus an AFTER DELETE trigger on items that older releases leave alone.
    "item-insights": [ITEM_INSIGHTS_VERSION, ITEM_INSIGHTS_DIGEST, applyItemInsightsSchema, verifyItemInsightsSchema, [GENERATION_FOLLOW_VERSION, GENERATION_APPROVAL_VERSION]],
    // Additive: one new table each, that nothing else refers to. Restyle rows are ordinary approved generations.
    "inspiration": [INSPIRATION_VERSION, INSPIRATION_DIGEST, applyInspirationSchema, verifyInspirationSchema, []],
    "restyle": [RESTYLE_VERSION, RESTYLE_DIGEST, applyRestyleSchema, verifyRestyleSchema, [GENERATION_FOLLOW_VERSION, GENERATION_APPROVAL_VERSION]],
  }[phase];
  const prereqs = [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, CANVAS_PHASE_VERSION, ...after];
  const path = databasePath(args.data), dataPrefix = join(args.data, sep), out = args.receipt ? safePath(args.receipt, "receipt") : null;
  if (out?.startsWith(dataPrefix)) throw new Error("receipt inside migration root");
  if (args.apply) { assertNoOpenHandles(path); recoverStale(path); }
  const inputFiles = snapshotFiles(path), inputHash = inputFiles["stash.db"];
  const stage = args.apply ? stageFor(path) : (() => {
    const tempRoot = realpathSync(tmpdir());
    if (tempRoot === args.data || tempRoot.startsWith(dataPrefix)) throw new Error("set TMPDIR outside --data");
    return { dir: mkdtempSync(join(tempRoot, `stash-${phase}-`)) };
  })();
  await runWithSwap(path, inputFiles, stage, out, phase, true, () => {
    const marker = withDb(openSnapshot(path, inputFiles, join(stage.dir, "source")), target => {
      integrity(target);
      for (const p of prereqs) if (!migrationRow(target, p)) throw new Error(`${phase} requires a fully migrated workspace`);
      const m = migrationRow(target, version);
      if (!args.verify && !m) inTx(target, () => { applySchema(target); integrity(target); });
      verifySchema(target); integrity(target);
      return m;
    });
    const staged = join(stage.dir, "source", "stash.db");
    const outputFiles = args.apply && !marker ? snapshotFiles(staged) : inputFiles;
    const body = { phase, status: args.verify ? "verified" : args["dry-run"] ? "dry-run" : marker ? "already-applied" : "applied", version, receiptDigest, inputFiles, inputHash, outputFiles, outputHash: outputFiles["stash.db"] };
    return { body, staged: args.apply && !marker ? staged : null };
  });
}

async function main() {
  const { values: args } = parseArgs({
    options: Object.fromEntries(["dry-run", "apply", "verify"].map(k => [k, { type: "boolean" }])
      .concat(["interrupt-at", "store", "data", "before", "owner-provider", "owner-email", "receipt"].map(k => [k, { type: "string" }]))
      .concat([["phase", { type: "string", default: "tables" }]])),
    strict: true,
  });
  if (!["tables", "store", "canvas", "generation-follow", "generation-approval", "item-insights", "inspiration", "restyle"].includes(args.phase)) throw new Error("unknown migration phase");
  if ([args["dry-run"], args.apply, args.verify].filter(Boolean).length !== 1) throw new Error("choose exactly one of --dry-run, --apply, --verify");
  if (["generation-follow", "generation-approval", "item-insights", "inspiration", "restyle"].includes(args.phase)) return generationSchemaPhase(args);
  if (args.phase === "canvas") return canvasPhase(args);
  if (args["interrupt-at"]) throw new Error("interrupt injection is only for canvas phase");
  if (args.phase === "store") return storePhase(args);
  if (args.store) throw new Error("--store requires --phase store");
  return tablesPhase(args);
}
main().catch(error => { console.error("migration failed:", error.message); process.exitCode = 1; });
