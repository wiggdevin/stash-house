#!/usr/bin/env node
/**
 * Tables-only migration for an offline candidate snapshot. Source must be quiesced, including its WAL files.
 * The staged file is verified before atomic replacement; media and canvas data are deliberately untouched.
 */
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

import { CANVAS_PHASE_VERSION,CANVAS_UPDATE_SCHEMA,SYNC_GRANT_SCHEMA,requireRunAuthorityShape } from "../../packages/data/src/canvas-schema.ts";
import { applyGenerationFollowSchema, verifyGenerationFollowSchema, GENERATION_FOLLOW_VERSION, GENERATION_FOLLOW_DIGEST } from "../../packages/data/src/generation-follow.ts";
import { applyGenerationApprovalSchema, verifyGenerationApprovalSchema, GENERATION_APPROVAL_VERSION, GENERATION_APPROVAL_DIGEST } from "../../packages/data/src/generation-approval.ts";
import { canvasMigrationState } from "../../packages/doc/src/migration.ts";

const tables = Object.keys(TENANT_TABLES);
const personal = PERSONAL_WORKSPACE_ID;
const dropped = new Set(["credentials", "credential_usage"]);
const digest = value => createHash("sha256").update(value).digest("hex");
function fileHash(path) {
  const fd=openSync(path,"r"), hash=createHash("sha256"), buf=Buffer.alloc(1024*1024);
  try { for(let n;(n=readSync(fd,buf,0,buf.length,null))>0;) hash.update(buf.subarray(0,n)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}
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
const blocked = [join(homedir(), "projects/stash-house-v2/data"), join(homedir(),"projects/stash-house-v2/capture"), join(homedir(), "projects/clones/stash-library-data")];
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
function assertNoOpenHandles(path, pair = false) {
  const name = basename(path);
  const databases = pair ? "stash.db and canvas.db" : name;
  const files = FILE_SUFFIXES.map(suffix => path + suffix).filter(file => existsSync(file));
  const found = spawnSync("lsof", ["-t", "--", ...files], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin` } });
  // lsof exits 1 with no output when nothing holds the files.
  if (found.error || found.signal || (found.status !== 0 && !(found.status === 1 && !found.stdout.trim()))) {
    throw new Error(`cannot check for open handles on ${databases} (lsof failed for ${name}); refusing to replace it`);
  }
  const holders = [...new Set(found.stdout.split("\n").map(line => line.trim()).filter(Boolean))].filter(pid => pid !== String(process.pid));
  if (holders.length) {
    throw new Error(`${name} is open in another process (pid ${holders.join(", ")}); stop the web, sync and savee-sync services and close ${databases} before --apply`);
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

const MEDIA_TOP = new Set(["uploads","makes","web-refs"]);
const UPLOAD_RE = /^uploads\/u_[a-f0-9]{32}\.(jpg|jpeg|png|webp|gif|avif|mp4|webm|mov)$/;
const STORE_RECORD = ".stash-store-migration.json";
const STORE_FORMAT = "stash-store-phase-v1";
function syncFile(path) { const fd=openSync(path,"r"); try { fsyncSync(fd); } catch(error) { if(error.code!=="EINVAL" || !lstatSync(path).isDirectory()) throw error; } finally { closeSync(fd); } }
function mediaManifest(root,legacy=false,ownedStage=null) {
  const entries={};
  function walk(dir,prefix) {
    for(const name of readdirSync(dir).sort()) {
      if(!prefix && legacy && name==="workspaces") continue;
      if(!prefix && ownedStage && name===ownedStage) {checkPrivateStage(join(root,name));continue;}
      if(!prefix && !MEDIA_TOP.has(name)) throw new Error("unknown media layout: "+name);
      if(/[\\%\x00-\x1f]/.test(name)) throw new Error("unsafe media name");
      const rel=prefix?prefix+"/"+name:name, file=join(dir,name), info=lstatSync(file);
      if(info.isSymbolicLink() || realpathSync(file)!==file) throw new Error("media links refused: "+rel);
      if(info.isDirectory()) { entries[rel]={dir:true}; walk(file,rel); }
      else if(info.isFile() && prefix) entries[rel]={bytes:info.size,sha256:fileHash(file),mtime:info.mtimeMs};
      else throw new Error("unknown media entry: "+rel);
    }
  }
  walk(root,"");
  return entries;
}
function treeEqual(a,b) {
  const normalize=x=>Object.fromEntries(Object.entries(x).map(([p,v])=>[p,v.dir?{dir:true}:{bytes:v.bytes,sha256:v.sha256}]));
  return sameFiles(normalize(a),normalize(b));
}
function copyMedia(source,dest,manifest) {
  mkdirSync(dest,{recursive:true,mode:0o700});
  for(const [rel,entry] of Object.entries(manifest)) {
    const target=join(dest,rel);
    if(entry.dir) mkdirSync(target,{mode:0o700});
    else { copyFileSync(join(source,rel),target); syncFile(target); }
  }
  if(!treeEqual(mediaManifest(dest),manifest)) throw new Error("staged media differs");
  for(const [rel,entry] of Object.entries(manifest).reverse()) if(entry.dir) syncFile(join(dest,rel));
  syncFile(dest); syncFile(dirname(dest));
}
function checkSpace(path,bytes) {
  const s=statfsSync(path,{bigint:true});
  if(s.bavail*s.bsize<BigInt(Math.ceil(bytes))) throw new Error("not enough free space for migration");
}
function readStoreRecord(file,path,store) {
  if(!existsSync(file)) return null;
  if(!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("unsafe store recovery record");
  const r=JSON.parse(readFileSync(file,"utf8"));
  if(r.format!==STORE_FORMAT || r.path!==path || r.store!==store || !/^[a-f0-9-]{36}$/.test(r.id) ||
    !["building","publishing","swapping","complete"].includes(r.state) || !Number.isSafeInteger(r.pid)) throw new Error("unknown store recovery record or mismatched roots");
  return r;
}
function storeStages(record) {
  return {db:join(dirname(record.path),".store-db-"+record.id),media:join(record.store,".store-media-"+record.id)};
}
/** A stage without this root's recovery record is not ours to remove. Name exactly what needs inspection. */
function assertNoUnmatchedStoreStages(data,store,record) {
  const owned=new Set(record?Object.values(storeStages(record)):[]);
  const unmatched=[...new Set([data,store])].flatMap(root=>readdirSync(root)
    .filter(name=>name.startsWith(".store-db-") || name.startsWith(".store-media-"))
    .map(name=>join(root,name)).filter(path=>!owned.has(path))).sort();
  if(unmatched.length) throw new Error("unmatched store staging (nothing removed): "+JSON.stringify(unmatched)+
    "; keep all writers stopped, confirm no migration is running, inspect and move the named entries to a recovery directory outside --data and --store, then rerun the same --apply command");
}
function checkPrivateStage(dir) {
  if(!existsSync(dir)) return;
  const info=lstatSync(dir);
  if(!info.isDirectory() || info.isSymbolicLink() || (info.mode&0o777)!==0o700 || realpathSync(dir)!==dir) throw new Error("unexpected recovery stage");
}
function checkPublished(store,manifest,markerDigest) {
  const workspaces=join(store,"workspaces"), dest=join(workspaces,"personal");
  if(!existsSync(dest) || lstatSync(workspaces).isSymbolicLink() || lstatSync(dest).isSymbolicLink() ||
      readdirSync(workspaces).sort().join(",")!==".stash-store-layout,personal" || !treeEqual(mediaManifest(dest),manifest) ||
      !lstatSync(join(workspaces,".stash-store-layout")).isFile() || readFileSync(join(workspaces,".stash-store-layout"),"utf8")!==markerDigest) throw new Error("published workspace tree differs");
}
function markerFor(db) {
  return phaseApplied(db) && db.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(STORE_PHASE_VERSION);
}
function rowManifests(db) {
  return Object.fromEntries(names(db).filter(t=>!["uploads","web_ref_sets","schema_migrations"].includes(t)).map(t=>[t,{count:count(db,t),digest:digest(JSON.stringify(rows(db,t,columns(db,t))))}]));
}
function buildStoreRegistry(db,manifest,legacyRoot) {
  if(!phaseApplied(db) || markerFor(db)) throw new Error("store phase requires tables-only database");
  if(count(db,"uploads")) throw new Error("unexpected pre-store upload registry");
  if(db.prepare("SELECT id FROM workspaces WHERE id<>'personal' LIMIT 1").get()) throw new Error("nonpersonal workspace exists before store phase");
  const actor=db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id=? AND role='owner' AND status='active'").get(personal)?.user_id;
  if(!actor) throw new Error("personal owner missing");
  db.exec(MEDIA_SCHEMA);
  let uploads=0,sets=0;
  for(const [rel,entry] of Object.entries(manifest)) {
    if(entry.dir) continue;
    if(rel.startsWith("uploads/")) {
      if(!UPLOAD_RE.test(rel)) throw new Error("unknown upload layout: "+rel);
      const id=rel.slice("uploads/".length);
      db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(personal,id,rel,actor,/\.(mp4|webm|mov)$/.test(rel)?"video":"image",entry.bytes,new Date(entry.mtime).toISOString(),"ready");
      uploads++;
    } else if(/^web-refs\/wr_[a-f0-9]{16}\.json$/.test(rel)) {
      const file=JSON.parse(readFileSync(join(legacyRoot,rel),"utf8"));
      if(file.id!==rel.slice("web-refs/".length,-5) || !Number.isFinite(Date.parse(file.createdAt))) throw new Error("bad web-reference set");
      db.prepare("INSERT INTO web_ref_sets VALUES (?,?,?,?)").run(personal,actor,file.id,file.createdAt); sets++;
    }
  }
  // Parse reference-bearing rows, count present and missing historical refs, and reject unsafe paths.
  const refs=new Set();
  function visit(v) {
    if(Array.isArray(v)) return v.forEach(visit);
    if(!v || typeof v!=="object") return;
    if(v.root==="store") {
      if(typeof v.path!=="string" || v.path.split("/").some(p=>!p || p==="." || p===".." || /[\\%\x00-\x1f]/.test(p))) throw new Error("unsafe stored media reference");
      refs.add(v.path);
    }
    Object.values(v).forEach(visit);
  }
  for(const [table,cols] of [["items","json"],["makes","json"],["make_versions","json"],["generation_jobs","json"],["agent_messages","events,context"]]) {
    for(const row of db.prepare(`SELECT ${cols} FROM ${table}`).all()) for(const val of Object.values(row)) if(val!==null) visit(JSON.parse(val));
  }
  return {uploads,sets,references:refs.size,missingReferences:[...refs].filter(p=>!manifest[p] || manifest[p].dir).sort()};
}
function finishStore(record,file) {
  receipt(file,{...record,state:"complete"}); syncFile(file);syncFile(dirname(file)); record.state="complete";
  const dirs=storeStages(record);
  try {for(const dir of Object.values(dirs)) {checkPrivateStage(dir);rmSync(dir,{recursive:true,force:true});}}
  catch {console.warn("store migration completed; private staging cleanup deferred");}
}
function rollbackStore(record,file) {
  const dirs=storeStages(record), destination=join(record.store,"workspaces");
  for(const dir of Object.values(dirs)) checkPrivateStage(dir);
  if(record.state==="swapping") rollbackSwap(record.path,dirs.db,record);
  else assertFrozen(record.path,record.inputFiles);
  if(!treeEqual(mediaManifest(record.store,true,basename(dirs.media)),record.media)) throw new Error("legacy media changed; retaining recovery");
  if(existsSync(destination)) {
    if(record.state==="building") throw new Error("unknown published content; retaining recovery");
    checkPublished(record.store,record.media,record.markerDigest);
    rmSync(destination,{recursive:true});
  }
  for(const dir of Object.values(dirs)) rmSync(dir,{recursive:true,force:true});
  rmSync(file);
}
function checkComplete(record,path,store) {
  assertFrozen(path,{"stash.db":record.outputHash});
  if(!treeEqual(mediaManifest(store,true),record.media)) throw new Error("legacy media differs");
  checkPublished(store,record.media,record.markerDigest);
  // The marker is checked on a read-only DB only after verifying its published data.
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    integrity(db);
    if(markerFor(db)?.receipt_digest!==record.markerDigest || !sameFiles(rowManifests(db),record.rows)) throw new Error("store marker or row manifest differs");
    if(count(db,"uploads")!==record.registry.uploads || count(db,"web_ref_sets")!==record.registry.sets) throw new Error("registry count differs");
  } finally {db.close();}
}
async function storePhase(args) {
  const path=databasePath(args.data), store=safePath(args.store??join(args.data,"store"),"store");
  if(!lstatSync(store).isDirectory() || contains(store,path) || store===args.data) throw new Error("unsafe or mismatched store root");
  const file=join(args.data,STORE_RECORD), destination=join(store,"workspaces");
  const out=args.receipt?safePath(args.receipt,"receipt"):null;
  if(out && (contains(args.data,out)||contains(store,out)||(args.before&&contains(args.before,out)))) throw new Error("receipt inside migration roots");
  const emit=body=>{ if(out) receipt(out,body); console.log(JSON.stringify(body)); };
  if(args.apply) assertNoOpenHandles(path);
  let record=readStoreRecord(file,path,store);
  if(args.apply) assertNoUnmatchedStoreStages(args.data,store,record);
  if(record && record.state!=="complete") {
    if(!args.apply) throw new Error("interrupted store migration; apply required for recovery");
    if(processExists(record.pid)) throw new Error("another store migration is still running");
    if(record.state==="swapping" && fileHash(path)===record.outputHash) {checkComplete(record,path,store);finishStore(record,file);}
    else {rollbackStore(record,file);record=null;}
  }
  if(record) {
    checkComplete(record,path,store);
    if(args.apply) for(const dir of Object.values(storeStages(record))) { checkPrivateStage(dir); rmSync(dir,{recursive:true,force:true}); }
    if(args.verify) {
      const before=databasePath(args.before);
      const beforeStore=safePath(join(args.before,"store"),"before store");
      if(before===path || beforeStore===store || !sameFiles(snapshotFiles(before),record.inputFiles) || !treeEqual(mediaManifest(beforeStore),record.media)) throw new Error("before snapshot differs");
    }
    emit({phase:"store",status:args.verify?"verified":"already-applied",inputFiles:record.inputFiles,outputHash:record.outputHash,registry:record.registry,mediaEntries:Object.keys(record.media).length});
    return;
  }
  if(args.verify || existsSync(destination)) throw new Error("no verified store publication; unknown or partial destination");
  const inputFiles=snapshotFiles(path), media=mediaManifest(store);
  const bytes=Object.values(media).reduce((n,v)=>n+(v.bytes??0),0);
  const dbBytes=Object.keys(inputFiles).reduce((n,k)=>n+lstatSync(join(args.data,k)).size,0);
  let previewRoot=null;
  if(args.apply) {
    checkSpace(store,bytes+16*1024*1024);
    checkSpace(args.data,dbBytes*4+(lstatSync(store).dev===lstatSync(args.data).dev?bytes:0)+16*1024*1024);
  } else {
    // A dry run does not publish; even a hard kill must leave no stage in either input root.
    const temp=safePath(realpathSync(tmpdir()),"dry-run temp root");
    if(contains(args.data,temp)||contains(store,temp)||lstatSync(temp).dev!==lstatSync(args.data).dev)
      throw new Error("set TMPDIR to a private staging location on the data volume outside --data and --store");
    checkSpace(temp,dbBytes*4+bytes+16*1024*1024);
    previewRoot=mkdtempSync(join(temp,"stash-store-dry-run-"));
  }
  record={format:STORE_FORMAT,id:randomUUID(),path,store,pid:process.pid,state:"building",inputFiles,media};
  const dirs=previewRoot?{db:join(previewRoot,"db"),media:join(previewRoot,"media")}:storeStages(record);
  let source,target;
  try {
    if(args.apply) {receipt(file,record);syncFile(file);syncFile(dirname(file));}
    mkdirSync(dirs.db,{mode:0o700});
    mkdirSync(dirs.media,{mode:0o700});
    source=openSnapshot(path,inputFiles,join(dirs.db,"source"));
    if(!phaseApplied(source) || markerFor(source)) throw new Error("store phase requires tables marker and no store marker");
    integrity(source);
    record.rows=rowManifests(source);
    const staged=join(dirs.db,"stash.db");
    await backup(source,staged);
    source.close();source=null;
    copyMedia(store,join(dirs.media,"personal"),media);
    target=new DatabaseSync(staged);
    target.exec("PRAGMA journal_mode=DELETE;PRAGMA foreign_keys=ON");
    record.registry=buildStoreRegistry(target,media,store);
    if(!sameFiles(rowManifests(target),record.rows)) throw new Error("tenant rows changed");
    record.markerDigest=digest(JSON.stringify({inputFiles,media,registry:record.registry,rows:record.rows}));
    const layoutFile=join(dirs.media,".stash-store-layout");
    writeFileSync(layoutFile,record.markerDigest,{flag:"wx",mode:0o600});syncFile(layoutFile);syncFile(dirs.media);
    const email=target.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION).owner_email;
    target.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(STORE_PHASE_VERSION,new Date().toISOString(),record.markerDigest,email);
    integrity(target);target.close();target=null;chmodSync(staged,0o600);syncFile(staged);
    record.outputHash=fileHash(staged);
    assertFrozen(path,inputFiles);
    if(!treeEqual(mediaManifest(store,false,args.apply?basename(dirs.media):null),media)) throw new Error("legacy media changed during staging");
    const body={phase:"store",status:args.apply?"applied":"dry-run",inputFiles,outputHash:record.outputHash,registry:record.registry,mediaEntries:Object.keys(media).length};
    if(args.apply) {
      assertNoOpenHandles(path);
      record.state="publishing";receipt(file,record);syncFile(file);syncFile(dirname(file));
      renameSync(dirs.media,destination);syncFile(store);
      checkPublished(store,media,record.markerDigest);assertFrozen(path,inputFiles);assertNoOpenHandles(path);
      if(!treeEqual(mediaManifest(store,true),media)) throw new Error("legacy media changed before commit");
      const original=originalPath(dirs.db);
      mkdirSync(dirname(original),{mode:0o700});
      copyFileSync(path,original);syncFile(original);
      if(fileHash(original)!==inputFiles["stash.db"]) throw new Error("rollback copy differs");
      record.state="swapping";receipt(file,record);syncFile(file);syncFile(dirname(file));
      for(const suffix of FILE_SUFFIXES.slice(1)) if(Object.hasOwn(inputFiles,"stash.db"+suffix)) renameSync(path+suffix,original+suffix);
      renameSync(staged,path);syncFile(args.data);
      checkComplete(record,path,store);
      if(out) receipt(out,body);
      finishStore(record,file);
      console.log(JSON.stringify(body));
    } else emit(body);
  } catch(error) {
    source?.close();target?.close();
    if(args.apply && record.state!=="complete") {
      try {rollbackStore(record,file);} catch(recovery) {throw new Error("store recovery required: "+recovery.message);}
      if(out) {try {receipt(out,{phase:"store",status:"failed",inputFiles,outputHash:inputFiles["stash.db"]});} catch { /* original failure remains authoritative */ }}
    }
    throw error;
  } finally {
    if(previewRoot) rmSync(previewRoot,{recursive:true,force:true});
  }
}

const CANVAS_FILES=["stash.db","canvas.db"];
const CANVAS_RECORD=".stash-canvas-migration.json";
const CANVAS_FORMAT="stash-canvas-phase-v1";
const legacyName=/^project:([A-Za-z0-9_-]{1,128})(?::doc:([A-Za-z0-9-]{8,64}))?$/;
function offlineCanvasPaths(root) {
  safePath(root,"data");
  return Object.fromEntries(CANVAS_FILES.map(name=>{
    const path=join(root,name);
    if (!lstatSync(path).isFile() || realpathSync(path)!==path) throw new Error("invalid "+name);
    if (["-wal","-shm","-journal"].some(s=>existsSync(path+s))) throw new Error(name+" has sidecars; checkpoint and close both databases");
    assertNoOpenHandles(path,true);
    return [name,path];
  }));
}
function offlineCanvasPair(root) {
  return Object.fromEntries(Object.entries(offlineCanvasPaths(root)).map(([name,path])=>[name,fileHash(path)]));
}
/** Only for the offline, sidecar-free canvas pair and its hash-checked backups.
 * A plain read-only open of a WAL-mode file creates WAL/SHM sidecars; immutable does not.
 */
function openFrozenCanvas(path) {
  const url=pathToFileURL(path);
  url.searchParams.set("immutable","1");
  return new DatabaseSync(url,{readOnly:true});
}
function durableRecord(file,record) {receipt(file,record);syncFile(file);syncFile(dirname(file));}
function canvasRows(db) {
  return db.prepare("SELECT seq,name,data,created_at FROM doc_updates ORDER BY seq").all();
}
function legacyDocuments(db) {
  const groups=new Map();
  for(const row of canvasRows(db)){
    const match=legacyName.exec(row.name);
    if(!match || match[0]!==row.name)throw new Error("unexpected legacy document name");
    let group=groups.get(row.name);
    if(!group){
      group={name:"workspace:personal:"+row.name,canvasId:match[1],guid:match[2]??null,rows:[]};
      groups.set(row.name,group);
    }
    group.rows.push(row);
  }
  const orphans=[...groups.values()].filter(g=>g.guid&&!groups.has("project:"+g.canvasId)).map(g=>({subdoc:g.name,canvasId:g.canvasId}));
  if(orphans.length)throw Object.assign(new Error("orphan subdocuments"),{orphans});
  return [...groups.values()];
}
function stashManifest(db) {
  return Object.fromEntries(names(db).filter(t=>!["canvases","canvas_subdocs","sync_grants","agent_runs","schema_migrations"].includes(t)).map(t=>[
    t,{rows:rows(db,t,columns(db,t)),keys:t==="makes"?null:db.prepare(`PRAGMA foreign_key_list(${q(t)})`).all()},
  ]));
}
function schemaManifest(db) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name")
    .all().filter(row=>!(row.type==="table"&&row.name==="makes")&&!row.name.startsWith("sync_grants")&&!row.name.startsWith("agent_runs"));
}
function rebuildMakesFk(db) {
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='makes'").get().sql;
  const start=sql.indexOf("("),end=sql.lastIndexOf(")");
  const indexes=db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='makes' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
  const cols=columns(db,"makes").map(q).join(",");
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;");
  try {
    db.exec("CREATE TABLE makes_canvas_phase "+sql.slice(start,end)+", FOREIGN KEY(workspace_id,canvas_id) REFERENCES canvases(workspace_id,id)"+sql.slice(end));
    db.exec(`INSERT INTO makes_canvas_phase(${cols}) SELECT ${cols} FROM makes; DROP TABLE makes; ALTER TABLE makes_canvas_phase RENAME TO makes;`);
    for(const index of indexes)db.exec(index.sql);
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  finally{db.exec("PRAGMA foreign_keys=ON");}
}
function verifyCanvasPair(oldStash,oldCanvas,newStash,newCanvas) {
  requireRunAuthorityShape(newStash);
  for(const db of [oldStash,oldCanvas,newStash,newCanvas])integrity(db);
  const documents=legacyDocuments(oldCanvas);
  const before=canvasRows(oldCanvas),after=canvasRows(newCanvas);
  if(before.length!==after.length)throw new Error("canvas row count differs");
  const scoped=newCanvas.prepare("SELECT workspace_id,canvas_id,subdoc_guid FROM doc_updates WHERE seq=?");
  for(let i=0;i<before.length;i++){
    const a=before[i],b=after[i],m=legacyName.exec(a.name),c=scoped.get(a.seq);
    if(a.seq!==b.seq||a.created_at!==b.created_at||"workspace:personal:"+a.name!==b.name||
      !Buffer.from(a.data).equals(Buffer.from(b.data))||c.workspace_id!=="personal"||c.canvas_id!==m[1]||c.subdoc_guid!==(m[2]??null)) throw new Error("canvas row differs");
  }
  for(const doc of documents){
    const a=canvasMigrationState(doc.rows.map(r=>r.data)).merged;
    const b=canvasMigrationState(after.filter(r=>r.name===doc.name).map(r=>r.data)).merged;
    if(!Buffer.from(a).equals(Buffer.from(b)))throw new Error("merged document differs");
    const registered=newStash.prepare("SELECT 1 FROM canvases WHERE workspace_id='personal' AND id=? AND deleted_at IS NULL").get(doc.canvasId);
    if(!registered || doc.guid&&!newStash.prepare("SELECT 1 FROM canvas_subdocs WHERE workspace_id='personal' AND canvas_id=? AND guid=?").get(doc.canvasId,doc.guid))throw new Error("missing document registry");
  }
  if(!sameFiles(stashManifest(oldStash),stashManifest(newStash))||!sameFiles(schemaManifest(oldStash),schemaManifest(newStash)))throw new Error("unrelated stash rows or schema changed");
  const oldMarkers=oldStash.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  const newMarkers=newStash.prepare("SELECT * FROM schema_migrations WHERE version<>? ORDER BY version").all(CANVAS_PHASE_VERSION);
  if(!sameFiles(oldMarkers,newMarkers))throw new Error("earlier markers changed");
  const fk=newStash.prepare("PRAGMA foreign_key_list(makes)").all();
  if(!fk.some(r=>r.table==="canvases"&&r.from==="workspace_id"&&r.to==="workspace_id")||
     !fk.some(r=>r.table==="canvases"&&r.from==="canvas_id"&&r.to==="id"))throw new Error("makes canvas FK missing");
  const oldKeys=oldStash.prepare("PRAGMA foreign_key_list(makes)").all().map(r=>[r.table,r.from,r.to,r.on_update,r.on_delete]);
  const newKeys=fk.filter(r=>r.table!=="canvases").map(r=>[r.table,r.from,r.to,r.on_update,r.on_delete]);
  if(!sameFiles(oldKeys,newKeys))throw new Error("unrelated makes foreign keys changed");
  return {rows:before.length,documents:documents.length,roots:documents.filter(g=>!g.guid).length,subdocs:documents.filter(g=>g.guid).length};
}
function buildCanvasPair(oldStash,oldCanvas,newStash,newCanvas){
  if(!markerFor(oldStash)||oldStash.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION))throw new Error("canvas phase requires tables and store markers, no canvas marker");
  const owner=oldStash.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner' AND status='active'").get()?.user_id;
  if(!owner)throw new Error("personal owner missing");
  const documents=legacyDocuments(oldCanvas), roots=new Set(documents.filter(g=>!g.guid).map(g=>g.canvasId));
  const orphans=oldStash.prepare("SELECT workspace_id,id,canvas_id FROM makes").all().filter(m=>m.workspace_id!=="personal"||!roots.has(m.canvas_id));
  if(orphans.length)throw Object.assign(new Error("orphan makes"),{orphans});
  newCanvas.exec(CANVAS_UPDATE_SCHEMA);
  // The column list includes two identifiers, the exact legacy blob, and timestamp.
  const insert=newCanvas.prepare("INSERT INTO doc_updates(seq,name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,'personal',?,?,?,?)");
  for(const doc of documents)for(const row of doc.rows)insert.run(row.seq,doc.name,doc.canvasId,doc.guid,row.data,row.created_at);
  const oldSeq=oldCanvas.prepare("SELECT seq FROM sqlite_sequence WHERE name='doc_updates'").get()?.seq;
  if(oldSeq!==undefined)newCanvas.prepare("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='doc_updates'").run(oldSeq);
  const time=new Date().toISOString();
  newStash.exec("PRAGMA foreign_keys=ON");
  for(const doc of documents.filter(d=>!d.guid)){
    const title=canvasMigrationState(doc.rows.map(r=>r.data)).title??doc.canvasId;
    newStash.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES ('personal',?,?,?,?) ON CONFLICT DO NOTHING").run(doc.canvasId,title,owner,time);
  }
  for(const doc of documents.filter(d=>d.guid))newStash.prepare("INSERT INTO canvas_subdocs VALUES ('personal',?,?) ON CONFLICT DO NOTHING").run(doc.canvasId,doc.guid);
  rebuildMakesFk(newStash);
  newStash.exec(SYNC_GRANT_SCHEMA);
  return verifyCanvasPair(oldStash,oldCanvas,newStash,newCanvas);
}
function assertCanvasStages(root,record){
  const known=new Set(record?[basename(record.stage),...Object.values(record.backups).map(path=>basename(path))]:[]);
  const unmatched=readdirSync(root).filter(name=>(name.startsWith(".canvas-phase-")||/^(stash|canvas)\.db\.legacy-/.test(name))&&!known.has(name));
  if(unmatched.length)throw new Error("unknown canvas migration artifacts; retaining originals: "+JSON.stringify(unmatched));
}
function canvasRecovery(root,file,record,args,out){
  if(record.format!==CANVAS_FORMAT||record.root!==root||!/^\d{8}T\d{6}-[a-f0-9-]{36}$/.test(record.id)||
     !["publishing","complete"].includes(record.state)||!Number.isSafeInteger(record.pid))throw new Error("unknown canvas recovery record");
  if(record.state==="publishing"&&record.pid!==process.pid&&processExists(record.pid))throw new Error("another canvas migration is running");
  const stage=join(root,".canvas-phase-"+record.id);
  const backups=Object.fromEntries(CANVAS_FILES.map(name=>[name,join(root,name+".legacy-"+record.id)]));
  if(!sameFiles(backups,record.backups)||record.stage!==stage)throw new Error("canvas recovery paths differ");
  try {
    assertCanvasStages(root,record);
    const paths=offlineCanvasPaths(root);
    if(args.apply&&record.state==="complete"){
      const stash=openFrozenCanvas(paths["stash.db"]);
      let migrated;
      try{requireRunAuthorityShape(stash);migrated=stash.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION);}
      finally{stash.close();}
      if(migrated){
        const body={phase:"canvas",status:"already-applied",message:"already migrated",input:record.input,output:record.output,backups,registry:record.registry};
        if(out){receipt(out,body);syncFile(out);syncFile(dirname(out));}
        console.log(JSON.stringify(body));return;
      }
    }
    const current=Object.fromEntries(Object.entries(paths).map(([name,path])=>[name,fileHash(path)]));
    return finishCanvasRecovery(root,file,record,args,out,stage,backups,current);
  }catch(error){
    // Do not automatically roll back: a changed pair can contain edits made after publication.
    const steps=[
      "Manual restore (only if rollback is intended; keep any newer edits separately):",
      "1. Stop all writers and close/checkpoint both databases; ensure no SQLite sidecars remain.",
      ...CANVAS_FILES.map(name=>`2. Verify ${backups[name]} is a regular file with recorded SHA-256 ${record.input[name]}.`),
      `3. Create a new recovery directory outside ${root}; move the current stash.db and canvas.db, ${file}, and the staging directory ${stage} (if present) into it, preserving them.`,
      ...CANVAS_FILES.map(name=>`4. Copy ${backups[name]} to ${join(root,name)} without overwriting any existing file; then move that legacy backup into the recovery directory.`),
      "5. Verify the restored pair against the recorded input hashes before restarting or retrying migration.",
    ];
    throw new Error(error.message+"\n"+steps.join("\n"));
  }
}
function finishCanvasRecovery(root,file,record,args,out,stage,backups,current){
  if(args.before&&!sameFiles(offlineCanvasPair(args.before),record.input))throw new Error("explicit before snapshot differs from recorded originals");
  for(const name of CANVAS_FILES){
    const backup=backups[name];
    if(!lstatSync(backup).isFile()||realpathSync(backup)!==backup||fileHash(backup)!==record.input[name])throw new Error("canvas recovery original differs");
    if(current[name]!==record.input[name]&&current[name]!==record.output[name])throw new Error("canvas recovery file changed; retaining originals");
  }
  const pending=CANVAS_FILES.filter(name=>current[name]!==record.output[name]);
  if(record.state==="complete"&&pending.length)throw new Error("completed canvas output changed");
  if(pending.length&&!args.apply)throw new Error("canvas publication interrupted; re-run --apply offline");
  if(pending.length){
    checkPrivateStage(stage);
    for(const name of pending){
      const staged=join(stage,name);
      if(!lstatSync(staged).isFile()||realpathSync(staged)!==staged||fileHash(staged)!==record.output[name])throw new Error("canvas staged file changed; retaining originals");
    }
    const candidate=openFrozenCanvas(pending.includes("stash.db")?join(stage,"stash.db"):join(root,"stash.db"));
    try{requireRunAuthorityShape(candidate);}finally{candidate.close();}
    // Marker is already in the staged stash.db and only becomes visible at the last rename.
    for(const name of ["canvas.db","stash.db"]){
      if(!pending.includes(name))continue;
      renameSync(join(stage,name),join(root,name));syncFile(root);
      if(name==="canvas.db"&&args["interrupt-at"]==="between")process.exit(75);
    }
  }
  if(args["interrupt-at"]==="after-publish")process.exit(75);
  if(!sameFiles(offlineCanvasPair(root),record.output))throw new Error("published canvas pair differs");
  const dbs=[backups["stash.db"],backups["canvas.db"],join(root,"stash.db"),join(root,"canvas.db")].map(openFrozenCanvas);
  try{
    const verified=verifyCanvasPair(...dbs);
    if(!sameFiles(verified,record.registry)||!dbs[2].prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION))throw new Error("canvas publication verification differs");
  }finally{for(const db of dbs)db.close();}
  // Immutable opens take no lock: prove nothing wrote to the pair while it was read.
  if(!sameFiles(offlineCanvasPair(root),record.output))throw new Error("published canvas pair changed during verification");
  const status=args.verify?"verified":record.state==="complete"?"already-applied":args.apply?"applied":"dry-run";
  // A dry run only reports: the record stays open and the staging directory stays until --apply (or --verify).
  if(record.state!=="complete"&&(args.apply||args.verify)){
    record.state="complete";durableRecord(file,record);
    if(existsSync(stage)){checkPrivateStage(stage);rmSync(stage,{recursive:true,force:true});syncFile(root);}
  }
  const body={phase:"canvas",status,input:record.input,output:record.output,backups,registry:record.registry};
  if(out){receipt(out,body);syncFile(out);syncFile(dirname(out));}
  console.log(JSON.stringify(body));
}
async function canvasPhase(args){
  if(args.store)throw new Error("canvas phase does not modify the store");
  if(args["interrupt-at"]&&(!args.apply||!["before-swap","between","after-publish"].includes(args["interrupt-at"])))throw new Error("invalid canvas interruption point");
  const root=safePath(args.data,"data"),out=args.receipt?safePath(args.receipt,"receipt"):null;
  const mediaRoot=process.env.STASH_STORE_MEDIA?resolve(process.env.STASH_STORE_MEDIA):null;
  if(out&&(contains(root,out)||mediaRoot&&contains(mediaRoot,out)||args.before&&contains(args.before,out)))throw new Error("receipt must be outside data, store and before roots");
  const file=join(root,CANVAS_RECORD);
  if(existsSync(file)){
    if(!lstatSync(file).isFile()||lstatSync(file).isSymbolicLink())throw new Error("unsafe canvas recovery record");
    return canvasRecovery(root,file,JSON.parse(readFileSync(file,"utf8")),args,out);
  }
  assertCanvasStages(root,null);
  if(args.verify)throw new Error("canvas verification requires publication record");
  if(args.before)throw new Error("--before only verifies against a recorded canvas publication");
  const input=offlineCanvasPair(root),id=new Date().toISOString().replace(/[-:]/g,"").slice(0,15)+"-"+randomUUID();
  const tempRoot=realpathSync(tmpdir());
  if(!args.apply&&(contains(root,tempRoot)||mediaRoot&&contains(mediaRoot,tempRoot)||lstatSync(tempRoot).dev!==lstatSync(root).dev))throw new Error("set TMPDIR on data volume outside the data root");
  const stage=args.apply?join(root,".canvas-phase-"+id):mkdtempSync(join(tempRoot,"stash-canvas-dry-run-"));
  if(args.apply)mkdirSync(stage,{mode:0o700});
  let publishing=false,oldStash,oldCanvas,newStash,newCanvas;
  try{
    // Checkpoint private snapshots; the offline originals remain byte-identical.
    oldStash=openSnapshot(join(root,"stash.db"),{"stash.db":input["stash.db"]},join(stage,"old-stash"));
    oldCanvas=openSnapshot(join(root,"canvas.db"),{"stash.db":input["canvas.db"]},join(stage,"old-canvas"));
    integrity(oldStash);integrity(oldCanvas);
    await backup(oldStash,join(stage,"stash.db"));
    newStash=new DatabaseSync(join(stage,"stash.db"));newStash.exec("PRAGMA journal_mode=DELETE;");
    newCanvas=new DatabaseSync(join(stage,"canvas.db"));
    const registry=buildCanvasPair(oldStash,oldCanvas,newStash,newCanvas);
    const ownerEmail=newStash.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION).owner_email;
    newStash.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(CANVAS_PHASE_VERSION,new Date().toISOString(),digest(JSON.stringify({input,registry})),ownerEmail);
    verifyCanvasPair(oldStash,oldCanvas,newStash,newCanvas);
    for(const db of [oldStash,oldCanvas,newStash,newCanvas])db.close();
    oldStash=oldCanvas=newStash=newCanvas=null;
    if(!sameFiles(offlineCanvasPair(root),input))throw new Error("canvas inputs changed");
    const output=Object.fromEntries(CANVAS_FILES.map(name=>{chmodSync(join(stage,name),0o600);syncFile(join(stage,name));return [name,fileHash(join(stage,name))];}));
    if(!args.apply){
      const body={phase:"canvas",status:"dry-run",input,output,registry};
      if(out)receipt(out,body);console.log(JSON.stringify(body));return;
    }
    for(const name of CANVAS_FILES){
      const original=join(root,name+".legacy-"+id);
      copyFileSync(join(root,name),original,1);chmodSync(original,0o600);syncFile(original);
      if(fileHash(original)!==input[name])throw new Error("canvas original copy differs");
    }
    syncFile(stage);syncFile(root);
    if(!sameFiles(offlineCanvasPair(root),input))throw new Error("canvas inputs changed before publication");
    const record={format:CANVAS_FORMAT,state:"publishing",root,id,pid:process.pid,input,output,registry,stage,backups:Object.fromEntries(CANVAS_FILES.map(name=>[name,join(root,name+".legacy-"+id)]))};
    durableRecord(file,record);publishing=true;
    if(args["interrupt-at"]==="before-swap")process.exit(75);
    return canvasRecovery(root,file,record,args,out);
  }catch(error){
    if(out&&!publishing)receipt(out,{phase:"canvas",status:"failed",input,orphans:error.orphans??[]});
    throw error;
  }finally{
    for(const db of [oldStash,oldCanvas,newStash,newCanvas])db?.close();
    if(!publishing)rmSync(stage,{recursive:true,force:true});
  }
}

/** Additive DDL on a frozen snapshot; publish with the same recoverable swap as the tables phase. */
async function generationSchemaPhase(args) {
  const phase = args.phase;
  const approval = phase === "generation-approval";
  const version = approval ? GENERATION_APPROVAL_VERSION : GENERATION_FOLLOW_VERSION;
  const receiptDigest = approval ? GENERATION_APPROVAL_DIGEST : GENERATION_FOLLOW_DIGEST;
  const applySchema = approval ? applyGenerationApprovalSchema : applyGenerationFollowSchema;
  const verifySchema = approval ? verifyGenerationApprovalSchema : verifyGenerationFollowSchema;
  const prerequisites = [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, CANVAS_PHASE_VERSION];
  if (approval) prerequisites.push(GENERATION_FOLLOW_VERSION);
  const path = databasePath(args.data);
  const out = args.receipt ? safePath(args.receipt,"receipt") : null;
  const dataPrefix = join(args.data,sep);
  if (out?.startsWith(dataPrefix)) throw new Error("receipt inside migration root");
  if (args.apply) { assertNoOpenHandles(path); recoverStale(path); }
  const inputFiles = snapshotFiles(path), inputHash = inputFiles["stash.db"];
  let stage;
  if (args.apply) stage = stageFor(path);
  else {
    const tempRoot = realpathSync(tmpdir());
    if (tempRoot === args.data || tempRoot.startsWith(dataPrefix)) throw new Error("set TMPDIR outside --data");
    stage = { dir:mkdtempSync(join(tempRoot,`stash-${phase}-`)) };
  }
  let target, body, swapping, retainStage = false;
  try {
    target = openSnapshot(path,inputFiles,join(stage.dir,"source"));
    integrity(target);
    for (const prerequisite of prerequisites)
      if (!target.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(prerequisite))
        throw new Error(`${phase} requires a fully migrated workspace`);
    const marker = target.prepare("SELECT receipt_digest FROM schema_migrations WHERE version=?").get(version);
    if (!args.verify && !marker) {
      target.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      try {
        applySchema(target);
        integrity(target);
        target.exec("COMMIT");
      } catch (error) { target.exec("ROLLBACK"); throw error; }
    }
    verifySchema(target);
    integrity(target);
    target.close(); target=undefined;
    const staged=join(stage.dir,"source","stash.db");
    assertFrozen(path,inputFiles);
    const outputFiles = args.apply && !marker ? snapshotFiles(staged) : inputFiles;
    body = {phase,status:args.verify?"verified":args["dry-run"]?"dry-run":marker?"already-applied":"applied",
      version,receiptDigest,inputFiles,inputHash,outputFiles,outputHash:outputFiles["stash.db"]};
    if (args.apply && !marker) {
      const original=originalPath(stage.dir);
      mkdirSync(dirname(original),{mode:0o700});
      copyFileSync(path,original);
      if (fileHash(original)!==inputHash) throw new Error("source changed while staging rollback copy");
      chmodSync(staged,0o600);
      syncFile(staged);
      syncFile(dirname(staged));
      assertFrozen(path,inputFiles);
      assertNoOpenHandles(path);
      swapping={...stage.marker,phase:"swapping",inputFiles,outputHash:body.outputHash};
      stageMarker(stage.dir,swapping);
      if(out) receipt(out,{...body,status:"swapping"});
      for(const suffix of FILE_SUFFIXES.slice(1))
        if(Object.hasOwn(inputFiles,"stash.db"+suffix))renameSync(path+suffix,original+suffix);
      renameSync(staged,path);
    }
    if(out) receipt(out,body);
    console.log(JSON.stringify(body));
  } catch (error) {
    if(swapping) {
      try { rollbackSwap(path,stage.dir,swapping); }
      catch (rollbackError) {
        retainStage=true;
        throw new Error("migration rollback requires recovery: "+rollbackError.message);
      }
      if (out) {
        try { receipt(out,{...body,status:"failed",outputFiles:inputFiles,outputHash:inputHash}); }
        catch { console.warn(`could not write ${phase} rollback receipt`); }
      }
    }
    throw error;
  } finally {
    target?.close();
    if (!retainStage) {
      try { rmSync(stage.dir,{recursive:true,force:true}); }
      catch { console.warn(`could not remove ${phase} staging directory`); }
    }
  }
}

async function main() {
  const { values: args } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, apply: { type: "boolean" }, verify: { type: "boolean" },
    phase: { type: "string", default: "tables" }, "interrupt-at": {type:"string"}, store: {type:"string"}, data: { type: "string" }, before: { type: "string" },
    "owner-provider": { type: "string" }, "owner-email": { type: "string" }, receipt: { type: "string" },
  }, strict: true });
  if (!["tables","store","canvas","generation-follow","generation-approval"].includes(args.phase)) throw new Error("unknown migration phase");
  if ([args["dry-run"], args.apply, args.verify].filter(Boolean).length !== 1) throw new Error("choose exactly one of --dry-run, --apply, --verify");
  if (args.phase === "generation-follow" || args.phase === "generation-approval") return generationSchemaPhase(args);
  if(args.phase==="canvas") return canvasPhase(args);
  if(args["interrupt-at"]) throw new Error("interrupt injection is only for canvas phase");
  if(args.phase==="store") return storePhase(args);
  if(args.store) throw new Error("--store requires --phase store");
  let email = args["owner-email"]?.trim().toLowerCase();
  if (!args.verify || args["owner-provider"] || email) {
    if (args["owner-provider"] !== "google" || !email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("provide --owner-provider google --owner-email");
  }
  const path = databasePath(args.data);
  const out = args.receipt ? safePath(args.receipt, "receipt") : null;
  if (out && (contains(args.data,out) || (args.before && contains(args.before,out)))) throw new Error("receipt must be outside the data and before directories");
  if (args.apply) { assertNoOpenHandles(path); recoverStale(path); }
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
