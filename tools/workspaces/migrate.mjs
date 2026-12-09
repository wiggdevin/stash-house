#!/usr/bin/env node
/**
 * Tables-only migration for an offline candidate snapshot. Source must be quiesced, including its WAL files.
 * The staged file is verified before atomic replacement; media and canvas data are deliberately untouched.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync, backup } from "node:sqlite";
import { parseArgs } from "node:util";
import { ensurePersonalOwnerRow, PERSONAL_WORKSPACE_ID } from "../../packages/data/src/personal-owner.ts";
import { IDENTITY_SCHEMA } from "../../packages/data/src/auth-schema.ts";
import { IDENTITY_TABLES, TABLES_PHASE_VERSION, TENANT_TABLES, WORKSPACE_SCHEMA } from "../../packages/data/src/workspace-schema.ts";

const tables = Object.keys(TENANT_TABLES);
const personal = PERSONAL_WORKSPACE_ID;
const dropped = new Set(["credentials", "credential_usage"]);
const digest = value => createHash("sha256").update(value).digest("hex");
const fileHash = path => digest(readFileSync(path));
const q = name => '"' + name.replaceAll('"', '""') + '"';
const names = db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const columns = (db, table) => db.prepare(`PRAGMA table_info(${q(table)})`).all().map(r => r.name);
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${q(table)}`).get().n;
const rows = (db, table, cols, expressions = cols.map(q)) =>
  db.prepare(`SELECT ${expressions.map((expr,i) => expr + " AS " + q(cols[i])).join(",")} FROM ${q(table)}`)
    .all().map(r => JSON.stringify(cols.map(c => r[c]))).sort();
// Only interrupted work and old resume handles are changed; every other legacy payload is byte-for-byte preserved.
const pendingGeneration = "status IN ('initiated','in_progress')";
const pendingRender = "status IN ('queued','running')";
function legacyProjection(table, cols) {
  return cols.map(c => {
    if (c === "claude_session") return "NULL";
    if (table === "generation_jobs") {
      if (c === "status") return `CASE WHEN ${pendingGeneration} THEN 'failure' ELSE status END`;
      if (c === "json") return `CASE WHEN ${pendingGeneration} THEN json_set(json,'$.status','failure','$.errorCode','internal') ELSE json END`;
    }
    if (table === "render_jobs") {
      if (c === "status") return `CASE WHEN ${pendingRender} THEN 'failed' ELSE status END`;
      if (c === "error") return `CASE WHEN ${pendingRender} THEN 'the server restarted during the render' ELSE error END`;
    }
    return q(c);
  });
}
const contains = (parent, child) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
const blocked = [join(homedir(), "projects/stash-house-v2/data"), join(homedir(), "projects/clones/stash-library-data")];
if (process.env.STASH_DATA_HOME) blocked.push(resolve(process.env.STASH_DATA_HOME));

function safePath(path, kind) {
  if (!path || !isAbsolute(path) || resolve(path) !== path) throw new Error(`${kind} must be an explicit normalized absolute path`);
  const parent = kind === "receipt" ? dirname(path) : path;
  if (blocked.some(p => contains(p, path)) || realpathSync(parent) !== parent) throw new Error(`unsafe ${kind} path`);
  if (kind !== "receipt" && lstatSync(path).isSymbolicLink()) throw new Error(`unsafe ${kind} symlink`);
  if (kind === "receipt" && existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error("unsafe receipt file");
  return path;
}

const FILE_SUFFIXES = ["", "-wal", "-shm"];
const STAGE_PREFIX = ".migration-";
const STAGE_MARKER = ".stash-workspace-migration.json";
const STAGE_FORMAT = "stash-workspace-migration-v1";

function databasePath(data) {
  safePath(data, "data");
  const path = join(data, "stash.db");
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error("stash.db must be a regular file, not a symlink");
  return path;
}
function snapshotFiles(path) {
  const result = {};
  if (existsSync(path + "-journal")) throw new Error("stash.db has a rollback journal; freeze writers and finish the transaction");
  for (const suffix of FILE_SUFFIXES) {
    const file = path + suffix;
    let info;
    try { info = lstatSync(file); }
    catch (error) { if (error.code === "ENOENT" && suffix) continue; throw error; }
    if (!info.isFile() || info.isSymbolicLink() || realpathSync(file) !== file) throw new Error("unsafe SQLite snapshot file");
    result["stash.db" + suffix] = fileHash(file);
  }
  return result;
}
/**
 * A process that still holds the source open keeps writing to the old inode after the swap, and those writes are lost.
 * Byte hashes cannot see an idle holder, so --apply asks the OS. No answer from lsof is a refusal, never a pass.
 */
function assertNoOpenHandles(path) {
  const files = FILE_SUFFIXES.map(suffix => path + suffix).filter(file => existsSync(file));
  const found = spawnSync("lsof", ["-t", "--", ...files], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin` } });
  // lsof exits 1 with no output when nothing holds the files.
  if (found.error || found.signal || (found.status !== 0 && !(found.status === 1 && !found.stdout.trim()))) {
    throw new Error("cannot check for open handles on stash.db (lsof failed); refusing to replace it");
  }
  const holders = [...new Set(found.stdout.split("\n").map(line => line.trim()).filter(Boolean))].filter(pid => pid !== String(process.pid));
  if (holders.length) {
    throw new Error(`stash.db is open in another process (pid ${holders.join(", ")}); stop the web, sync and savee-sync services before --apply`);
  }
}
const sameFiles = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function assertFrozen(path, expected) {
  if (!sameFiles(snapshotFiles(path), expected)) throw new Error("source changed during migration; refusing to replace it");
}

/** Copy the frozen byte set before SQLite opens anything. All recovery/checkpoint writes stay in the staging folder. */
function openSnapshot(path, expected, dir) {
  mkdirSync(dir, { mode: 0o700 });
  const target = join(dir, "stash.db");
  for (const suffix of FILE_SUFFIXES) {
    if (Object.hasOwn(expected, "stash.db" + suffix)) copyFileSync(path + suffix, target + suffix);
  }
  assertFrozen(path, expected);
  assertFrozen(target, expected);
  const db = new DatabaseSync(target);
  try {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint.busy !== 0 || db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete") {
      throw new Error("could not checkpoint the private snapshot");
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function stageMarker(dir, marker) { receipt(join(dir, STAGE_MARKER), marker); }
function stageFor(path) {
  const dir = mkdtempSync(join(dirname(path), STAGE_PREFIX));
  chmodSync(dir, 0o700);
  const marker = { format: STAGE_FORMAT, source: path, pid: process.pid, phase: "building" };
  stageMarker(dir, marker);
  return { dir, marker };
}
function originalPath(dir) { return join(dir, "original", "stash.db"); }

/** Restore the original database and its WAL/SHM if a swap did not finish. Never overwrite an unexpected file. */
function rollbackSwap(path, dir, marker) {
  const original = originalPath(dir), input = marker.inputFiles;
  const current = fileHash(path);
  if (current === marker.outputHash) {
    if (fileHash(original) !== input["stash.db"]) throw new Error("migration rollback copy does not match input");
    renameSync(original, path);
  } else if (current !== input["stash.db"]) {
    throw new Error("database changed after interrupted migration; retaining recovery folder");
  }
  for (const suffix of FILE_SUFFIXES.slice(1)) {
    const key = "stash.db" + suffix;
    if (!Object.hasOwn(input,key)) continue;
    const from = original + suffix, to = path + suffix;
    if (existsSync(to)) {
      if (fileHash(to) !== input[key]) throw new Error("SQLite sidecar changed during recovery");
    } else {
      if (fileHash(from) !== input[key]) throw new Error("SQLite sidecar rollback copy differs");
      renameSync(from,to);
    }
  }
  assertFrozen(path,input);
}
function processExists(pid) {
  try { process.kill(pid,0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}
/** Only reclaim tool-marked, private staging folders belonging to this source and a dead process. */
function recoverStale(path) {
  const parent = dirname(path);
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(STAGE_PREFIX)) continue;
    const dir = join(parent,name), info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700) continue;
    const mark = join(dir,STAGE_MARKER);
    let marker;
    try {
      const markerInfo = lstatSync(mark);
      if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) continue;
      marker = JSON.parse(readFileSync(mark,"utf8"));
    } catch { continue; }
    if (marker?.format !== STAGE_FORMAT || marker.source !== path || !Number.isSafeInteger(marker.pid) || marker.pid <= 1 ||
        !["building","swapping"].includes(marker.phase)) continue;
    if (processExists(marker.pid)) throw new Error("another migration is still running");
    if (marker.phase === "swapping") {
      // A verified rename is a completed swap even if the process died before publishing the final receipt.
      if (fileHash(path) === marker.outputHash) {
        if (!sameFiles(snapshotFiles(path), {"stash.db":marker.outputHash})) throw new Error("migration output changed; retaining recovery folder");
      } else rollbackSwap(path,dir,marker);
    }
    rmSync(dir,{recursive:true,force:true});
  }
}

function integrity(db) {
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("SQLite integrity check failed");
  const checks = db.prepare("PRAGMA foreign_key_check").all();
  if (checks.length) {
    const orphans = checks.map(row => {
      const keys = db.prepare(`PRAGMA table_info(${q(row.table)})`).all().filter(c=>c.pk>0).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
      const primaryKey = keys.length && row.rowid !== null
        ? db.prepare(`SELECT ${keys.map(q).join(",")} FROM ${q(row.table)} WHERE rowid=?`).get(row.rowid)
        : {};
      return { table:row.table, rowid:row.rowid, parent:row.parent, foreignKey:row.fkid, keys:primaryKey };
    });
    throw Object.assign(new Error("foreign key check failed: " + JSON.stringify(orphans)), { orphans });
  }
}
function phaseApplied(db) {
  return names(db).includes("schema_migrations") &&
    !!db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION);
}
function legacyShape(db) {
  const actual = names(db);
  for (const table of tables) {
    if (!actual.includes(table) || columns(db, table).includes("workspace_id")) throw new Error(`unsupported legacy table shape: ${table}`);
  }
  for (const table of actual) {
    if (!tables.includes(table) && !IDENTITY_TABLES.includes(table)) throw new Error(`unrecognized legacy table: ${table}`);
  }
}
function owner(db, email) {
  const userId = ensurePersonalOwnerRow(db, Date.now());
  const identities = db.prepare("SELECT email FROM identities WHERE user_id=?").all(userId);
  if (identities.length && !identities.some(row => row.email.toLowerCase() === email)) throw new Error("configured owner email does not match the existing owner");
  return userId;
}
/** Rebuild all tenant tables in one transaction on the disposable staged snapshot. */
function rebuild(db, email) {
  legacyShape(db);
  integrity(db);
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  try {
    db.exec(IDENTITY_SCHEMA);
    const user = owner(db, email);
    // SQLite index names are database-global. Drop explicit indexes before recreating the scoped versions.
    for (const table of tables) {
      for (const index of db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table)) {
        db.exec(`DROP INDEX ${q(index.name)}`);
      }
      db.exec(`ALTER TABLE ${q(table)} RENAME TO ${q("legacy_" + table)}`);
    }
    db.exec(WORKSPACE_SCHEMA);
    for (const table of tables) {
      if (dropped.has(table)) continue;
      const old = "legacy_" + table, actor = TENANT_TABLES[table];
      const oldCols = columns(db, old).filter(c => c !== actor);
      const newCols = [ "workspace_id", actor, ...oldCols ];
      if (newCols.length !== columns(db, table).length || newCols.some(c => !columns(db, table).includes(c))) throw new Error(`column mismatch: ${table}`);
      const projection = legacyProjection(table,oldCols).join(",");
      db.prepare(`INSERT INTO ${q(table)} (${newCols.map(q).join(",")}) SELECT ?,?,${projection} FROM ${q(old)}`).run(personal, user);
    }
    // The credential digest is never migrated. Usage survives in an archive with no authority to authenticate.
    db.prepare("INSERT INTO retired_credential_usage SELECT ?,?,credential_id,day,bytes FROM legacy_credential_usage").run(personal,user);
    for (const table of tables) db.exec(`DROP TABLE ${q("legacy_" + table)}`);
    integrity(db);
    db.exec("COMMIT; PRAGMA foreign_keys=ON");
  } catch (error) {
    db.exec("ROLLBACK; PRAGMA foreign_keys=ON");
    throw error;
  }
}
function compare(before, after, email) {
  legacyShape(before);
  integrity(before); integrity(after);
  const user = after.prepare("SELECT user_id FROM workspace_members WHERE workspace_id=? AND role='owner' AND status='active'").get(personal)?.user_id;
  if (!user) throw new Error("owner missing after migration");
  const result = {};
  for (const table of tables) {
    const oldCount = count(before, table), newCount = count(after, table);
    if (dropped.has(table)) {
      if (newCount !== 0) throw new Error(`legacy grants survived in ${table}`);
      result[table] = { before: oldCount, after: newCount, dropped: oldCount };
      if (table === "credential_usage") {
        const cols = columns(before, table);
        if (JSON.stringify(rows(before,table,cols)) !== JSON.stringify(rows(after,"retired_credential_usage",cols))) throw new Error("credential usage history differs");
        result[table].archived = oldCount;
        if (after.prepare("SELECT 1 FROM retired_credential_usage WHERE workspace_id<>? OR user_id<>? LIMIT 1").get(personal,user)) throw new Error("historical usage scope differs");
      }
      continue;
    }
    const actor = TENANT_TABLES[table], oldCols = columns(before,table).filter(c => c !== actor);
    const a = rows(before,table,oldCols,legacyProjection(table,oldCols)), b = rows(after,table,oldCols);
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`payload/key mismatch: ${table}`);
    if (after.prepare(`SELECT 1 FROM ${q(table)} WHERE workspace_id<>? OR ${q(actor)}<>? LIMIT 1`).get(personal,user)) throw new Error(`scope mismatch: ${table}`);
    result[table] = { before: oldCount, after: newCount, rowsDigest: digest(JSON.stringify(a)) };
    if (table === "generation_jobs" || table === "render_jobs") {
      result[table].interrupted = before.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table === "generation_jobs" ? pendingGeneration : pendingRender}`).get().n;
    }
    if (table === "agent_conversations") result[table].clearedResumeHandles = before.prepare("SELECT count(*) AS n FROM agent_conversations WHERE claude_session IS NOT NULL").get().n;
  }
  if (after.prepare("SELECT 1 FROM agent_conversations WHERE claude_session IS NOT NULL LIMIT 1").get()) throw new Error("legacy resume handle survived");
  const marker = after.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION);
  if (marker && marker.owner_email !== email) throw new Error("owner email differs from migration");
  for (const table of IDENTITY_TABLES) {
    if (!names(before).includes(table)) continue;
    const cols = columns(before,table);
    const actual = new Set(rows(after,table,cols));
    if (rows(before,table,cols).some(row => !actual.has(row))) throw new Error(`existing identity data changed: ${table}`);
  }
  if (marker) {
    const expected = after.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION).receipt_digest;
    if (expected !== digest(JSON.stringify(result))) throw new Error("migration receipt digest mismatch");
  }
  return result;
}
function receipt(path, body) {
  const temp = join(dirname(path), `.receipt-${randomUUID()}.tmp`);
  const content = JSON.stringify(body, null, 2) + "\n";
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { if (existsSync(temp)) rmSync(temp); }
}

async function main() {
  const { values: args } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, apply: { type: "boolean" }, verify: { type: "boolean" },
    phase: { type: "string", default: "tables" }, data: { type: "string" }, before: { type: "string" },
    "owner-provider": { type: "string" }, "owner-email": { type: "string" }, receipt: { type: "string" },
  }, strict: true });
  if (args.phase !== "tables") throw new Error("unknown migration phase (only tables is implemented)");
  if ([args["dry-run"], args.apply, args.verify].filter(Boolean).length !== 1) throw new Error("choose exactly one of --dry-run, --apply, --verify");
  let email = args["owner-email"]?.trim().toLowerCase();
  if (!args.verify || args["owner-provider"] || email) {
    if (args["owner-provider"] !== "google" || !email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("provide --owner-provider google --owner-email");
  }
  const path = databasePath(args.data);
  const out = args.receipt ? safePath(args.receipt, "receipt") : null;
  if (out && (contains(args.data,out) || (args.before && contains(args.before,out)))) throw new Error("receipt must be outside the data and before directories");
  recoverStale(path);
  if (args.apply) assertNoOpenHandles(path);
  const inputFiles = snapshotFiles(path), inputHash = inputFiles["stash.db"];
  let source, body, stage, staged, beforePath, beforeFiles, swapping, retainStage = false;
  try {
    stage = stageFor(path);
    source = openSnapshot(path,inputFiles,join(stage.dir,"source"));
    integrity(source);
    if (args.verify) {
      if (!args.before) throw new Error("--verify requires --before");
      beforePath = databasePath(args.before);
      if (beforePath === path) throw new Error("--before must be a separate snapshot");
      beforeFiles = snapshotFiles(beforePath);
      const before = openSnapshot(beforePath,beforeFiles,join(stage.dir,"before"));
      try {
        if (!phaseApplied(source)) throw new Error("tables phase not applied");
        email ??= source.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION).owner_email;
        body = { phase: "tables", status: "verified", inputHash: beforeFiles["stash.db"], outputHash: inputHash,
          inputFiles: beforeFiles, outputFiles: inputFiles, tables: compare(before,source,email) };
      } finally { before.close(); }
    } else if (phaseApplied(source)) {
      const marker = source.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION);
      if (marker.owner_email !== email) throw new Error("owner email differs from migration");
      body = { phase: "tables", status: "already-applied", inputHash, outputHash: inputHash, inputFiles, outputFiles: inputFiles };
    } else {
      // Dry-run exercises the same copy, rebuild and verification as apply; only the final swap is skipped.
      staged = join(stage.dir,"stash.db");
      await backup(source, staged);
      const target = new DatabaseSync(staged);
      try {
        target.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;");
        rebuild(target,email);
        const manifest = compare(source,target,email);
        target.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(TABLES_PHASE_VERSION,new Date().toISOString(),digest(JSON.stringify(manifest)),email);
        // Do not leave old digests or resume handles in free pages of the new file.
        target.exec("VACUUM");
        integrity(target);
        body = { phase: "tables", status: args["dry-run"] ? "dry-run" : "applied", inputHash, inputFiles, tables: manifest };
      } finally { target.close(); }
      chmodSync(staged, 0o600);
      body.outputFiles = args["dry-run"] ? inputFiles : snapshotFiles(staged);
      body.outputHash = body.outputFiles["stash.db"];
    }
    source.close();
    source = undefined;
    assertFrozen(path,inputFiles);
    if (beforePath) assertFrozen(beforePath,beforeFiles);
    if (staged && args.apply) {
      // Preserve the original main bytes before detaching any sidecars. The durable marker allows a
      // subsequent invocation to restore a swap interrupted before the atomic main-file rename.
      const original = originalPath(stage.dir);
      mkdirSync(dirname(original),{mode:0o700});
      copyFileSync(path,original);
      if (fileHash(original) !== inputHash) throw new Error("source changed while staging rollback copy");
      assertFrozen(path,inputFiles);
      // Last check before the renames: a holder that opened the source during staging is refused here.
      assertNoOpenHandles(path);
      swapping = {...stage.marker,phase:"swapping",inputFiles,outputHash:body.outputHash};
      stageMarker(stage.dir,swapping);
      if (out) receipt(out,{...body,status:"swapping"});
      for (const suffix of FILE_SUFFIXES.slice(1)) {
        if (Object.hasOwn(inputFiles,"stash.db"+suffix)) renameSync(path+suffix,original+suffix);
      }
      renameSync(staged,path);
      // Only published after the actual swap. Receipt-write failures still restore the original byte set.
      if (out) receipt(out,body);
    } else if (out) receipt(out,body);
    console.log(JSON.stringify(body));
  } catch (error) {
    if (swapping) {
      try { rollbackSwap(path,stage.dir,swapping); }
      catch (rollbackError) {
        retainStage = true;
        throw new Error("migration rollback requires recovery: " + rollbackError.message);
      }
    }
    if (out && sameFiles(snapshotFiles(path),inputFiles)) receipt(out, {
      phase:"tables", status:"failed", inputHash, outputHash:inputHash, inputFiles, outputFiles:inputFiles,
      ...(error.orphans ? {orphans:error.orphans} : {}),
    });
    throw error;
  } finally {
    source?.close();
    if (stage && !retainStage) {
      try { rmSync(stage.dir,{recursive:true,force:true}); }
      catch { console.warn("migration staging cleanup deferred until next run"); }
    }
  }
}
main().catch(error => { console.error("migration failed:", error.message); process.exitCode = 1; });
