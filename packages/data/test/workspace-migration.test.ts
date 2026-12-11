import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, copyFileSync, cpSync, rmSync, readdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import { GenJobSchema, StashItemSchema } from "@stash/schema";
import { Store } from "../src/store";
import { AgentStore, MakeStore, getMakeVersion, getRenderJob, listFavoriteIds, pillBySlug, listRecentSearches, getBoardPrefs, listCredentials } from "../src/index";
import { ensurePersonalOwner, signInGoogle, readAuthSession } from "../src/auth";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { TENANT_TABLES } from "../src/workspace-schema";

// Every test here runs the migration CLI in child processes. Alone the file takes 34 s and a hard-kill test 2 s; beside
// the other data files one took 26 s and the file 89 s (Gate 1 check, 2026-12-11). The pause lets the worker report:
// spawnSync blocks its loop and vitest fails the run with "Timeout calling onTaskUpdate" after 60 s.
vi.setConfig({ testTimeout: 60_000 });
afterEach(() => new Promise<void>((r) => setTimeout(r, 20)));

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dataRoot = join(root, ".tmp/data-slice2");
const cli = join(root, "tools/workspaces/migrate.mjs");
const schema = readFileSync(new URL("./fixtures/wave2-wave3.sql", import.meta.url), "utf8");
const dirs: string[] = [];
const evidence = join(dataRoot, "migration-receipts");
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const tables = [
  "boards", "saves", "items", "memberships", "favorites", "agent_conversations", "agent_messages",
  "generation_jobs", "generation_spend", "makes", "make_versions", "render_jobs", "pills",
  "recent_searches", "board_prefs", "credentials", "credential_usage",
] as const;

type Journal = "rollback" | "wal" | "wal-uncheckpointed";
type DirectoryManifest = {[name: string]: string | DirectoryManifest};
function directoryManifest(dir: string): DirectoryManifest {
  return Object.fromEntries(readdirSync(dir).sort().map(name=>{
    const path=join(dir,name);
    return [name,statSync(path).isDirectory()?directoryManifest(path):hash(path)];
  }));
}
function copySnapshot(path: string, destination: string) {
  for (const suffix of ["","-wal","-shm"]) if (existsSync(path+suffix)) copyFileSync(path+suffix,join(destination,"stash.db"+suffix));
}
function fixture(wave: number, journal: Journal = "rollback", corruption?: "collision" | "orphan") {
  mkdirSync(dataRoot, { recursive: true });
  const dir = mkdtempSync(join(dataRoot, `migration-w${wave}-`));
  dirs.push(dir);
  const data = join(dir, "data"), before = join(dir, "before");
  mkdirSync(data); mkdirSync(before);
  const path = join(data, "stash.db");
  const seedPath=journal==="wal-uncheckpointed"?join(dir,"seed.db"):path;
  const db = new DatabaseSync(seedPath);
  db.exec("PRAGMA foreign_keys = ON;");
  if (journal!=="rollback") db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  db.exec(schema);
  const t = "2026-12-08T00:00:00.000Z";
  const item = StashItemSchema.parse({ ...FIXTURES.recipe, id: `u_${"b".repeat(32)}`, title: `Wave ${wave} sentinel` });
  const makeId = `m_${"c".repeat(32)}`, jobId = `g_${"d".repeat(32)}`, renderId = `r_${"e".repeat(32)}`;
  const job = GenJobSchema.parse({
    id: jobId, status: wave === 2 ? "success" : "in_progress", mode: "generate", provider: "mock",
    model: "fixture-model", prompt: "synthetic prompt", sources: [], credits: wave, itemId: item.id,
    canvasId: null, nodeId: null, requestedBy: "user", errorCode: null, createdAt: t, updatedAt: t,
  });
  db.prepare("INSERT INTO boards VALUES (?,?,?,?,?,?,?,?,?)").run("b_parent", "sentinel", item.title, null, item.id, null, 1, t, t);
  db.prepare("INSERT INTO boards VALUES (?,?,?,?,?,?,?,?,?)").run("b_child", "child", "Child", null, null, "b_parent", 0, t, t);
  db.prepare("INSERT INTO items VALUES (?,?,?,?,?)").run(item.id, item.kind, JSON.stringify(item), t, t);
  db.prepare("INSERT INTO saves VALUES (?,?,?,?,?,?,?)").run("s_1", "b_child", item.id, null, "a0", "note", t);
  db.prepare("INSERT INTO memberships VALUES (?,?,?,?,?)").run(item.id, item.id, null, "fixture", "a0");
  db.prepare("INSERT INTO favorites VALUES (?,?,?)").run("local", item.id, t);
  db.prepare("INSERT INTO agent_conversations VALUES (?,?,?,?,?,?)").run("c_fixture", "library", "Sentinel chat", "00000000-0000-4000-8000-000000000001", t, t);
  db.prepare("INSERT INTO agent_messages VALUES (?,?,?,?,?,?,?)").run("m_fixture", "c_fixture", "user", "Sentinel message", "[]", null, t);
  db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?)").run(job.id, job.status, item.id, null, JSON.stringify(job), t, t);
  db.prepare("INSERT INTO generation_spend VALUES (?,?,?,?,?)").run(job.id, "2026-12-08", "mock", wave, t);
  db.prepare("INSERT INTO makes VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(makeId, "main", "frame", wave === 2 ? "site" : "storyboard", "Sentinel make", "saved", item.id, 1, "{}", t, t);
  db.prepare("INSERT INTO make_versions VALUES (?,?,?,?,?)").run(makeId, 1, "fixture", "{}", t);
  db.prepare("INSERT INTO render_jobs VALUES (?,?,?,?,?,?,?)").run(renderId, makeId, wave === 2 ? "done" : "running", 1, null, t, t);
  db.prepare("INSERT INTO pills VALUES (?,?,?,?,?,?,?,?,?)").run("p_fixture", "sentinel", "Sentinel pill", "saved", "{}", 0, "a0", t, t);
  db.prepare("INSERT INTO recent_searches VALUES (?,?)").run("sentinel", t);
  db.prepare("INSERT INTO board_prefs VALUES (?,?,?,?)").run("b_child", "random", wave, t);
  db.prepare("INSERT INTO credentials VALUES (?,?,?,?,?,?,?,?,?,?)").run("cr_fixture", "extension", "Fixture", null, "synthetic-digest", "[]", t, null, t, null);
  db.prepare("INSERT INTO credential_usage VALUES (?,?,?)").run("cr_fixture", "2026-12-08", 12);
  if (corruption==="collision") db.prepare("INSERT INTO favorites SELECT 'legacy-other',item_id,created_at FROM favorites").run();
  if (corruption==="orphan") {
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare("INSERT INTO saves VALUES (?,?,?,?,?,?,?)").run("s_orphan","missing-board",item.id,null,"a0","private-note-sentinel",t);
  }
  if (journal==="wal-uncheckpointed") copySnapshot(seedPath,data);
  db.close();
  copySnapshot(path,before);
  return { dir, data, before, path, wave, journal };

}
function run(f: ReturnType<typeof fixture>, action: string, extra: string[] = [], preload?: string) {
  const receipt = join(f.dir, action.slice(2) + ".json");
  const result = spawnSync(process.execPath, [...(preload?["--import",preload]:[]),cli, action, "--phase", "tables", "--data", f.data,
    "--owner-provider", "google", "--owner-email", "owner@example.test", "--receipt", receipt, ...extra], { encoding: "utf8" });
  return { ...result, receipt, wave: f.wave, journal:f.journal };
}
function success(r: ReturnType<typeof run>, label: string) {
  expect(r.status, r.stderr).toBe(0);
  mkdirSync(evidence, { recursive: true });
  copyFileSync(r.receipt, join(evidence, `wave${r.wave}${r.journal==="rollback"?"":"-"+r.journal}-${label}.json`));
  return JSON.parse(readFileSync(r.receipt, "utf8"));
}
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe.each([2, 3])("wave %i synthetic migration", wave => {
  it("dry run is immutable, applies, verifies every table and key, and re-applies as no-op", { timeout: 30_000 }, () => {
    const f = fixture(wave), original = hash(f.path), frozen=directoryManifest(f.data), before=directoryManifest(f.before);
    expect(() => new Store({workspaceId:"personal",userId:"fixture"},f.path)).toThrow(/unmigrated stash.db/);
    expect(hash(f.path)).toBe(original);
    expect(success(run(f, "--dry-run"), "dry-run").phase).toBe("tables");
    expect(hash(f.path)).toBe(original);
    expect(directoryManifest(f.data)).toEqual(frozen);
    expect(directoryManifest(f.before)).toEqual(before);
    const applied = success(run(f, "--apply"), "apply");
    expect(applied.status).toBe("applied");
    expect(Object.keys(applied.tables).sort()).toEqual([...tables].sort());
    const migrated = hash(f.path), migratedFiles=directoryManifest(f.data);
    expect(migrated).not.toBe(original);
    expect(success(run(f, "--verify", ["--before", f.before]), "verify").status).toBe("verified");
    expect(directoryManifest(f.data)).toEqual(migratedFiles);
    expect(directoryManifest(f.before)).toEqual(before);
    expect(success(run(f, "--apply"), "reapply").status).toBe("already-applied");
    expect(directoryManifest(f.data)).toEqual(migratedFiles);
    expect(hash(f.path)).toBe(migrated);
    expect(hash(f.path)).toBe(migrated);
    mkdirSync(join(f.data,"store"));
    expect(storePhase(f,"--apply").status).toBe(0);
    vi.stubEnv("STASH_STORE_MEDIA",join(f.data,"store"));
    const db = new DatabaseSync(f.path);
    db.exec("PRAGMA foreign_keys = ON;");
    try {
      const owner = db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner'").get()!.user_id as string;
      const store=new Store({workspaceId:"personal",userId:owner},db);
      expect(store.listItems().map(i=>i.title)).toEqual([`Wave ${wave} sentinel`]);
      expect(store.listBoards()).toHaveLength(2);
      expect(signInGoogle({ db }, "wrong-subject", "other@example.test", "other@example.test", null)).toBeNull();
      const login = signInGoogle({ db }, "fixture-subject", "owner@example.test", "owner@example.test", null);
      expect(readAuthSession({ db }, login)?.userId).toBe(owner);
      expect(signInGoogle({ db }, "different-subject", "owner@example.test", "owner@example.test", null)).toBeNull();
      db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      for (const table of tables) {
        expect(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='other'`).get()!.n, table).toBe(0);
        const count = db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal'`).get()!.n;
        expect(count, table).toBe(table === "boards" ? 2 : ["credentials", "credential_usage"].includes(table) ? 0 : 1);
      }
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const generation = db.prepare("SELECT status,json FROM generation_jobs").get()!;
      const migratedJob = GenJobSchema.parse(JSON.parse(generation.json as string));
      expect(generation.status).toBe(wave === 2 ? "success" : "failure");
      expect(migratedJob.status).toBe(generation.status);
      expect(db.prepare("SELECT status FROM render_jobs").get()!.status).toBe(wave === 2 ? "done" : "failed");
      expect(db.prepare("SELECT claude_session FROM agent_conversations").get()!.claude_session).toBeNull();
      expect(readFileSync(f.path).includes(Buffer.from("synthetic-digest"))).toBe(false);
      expect(readFileSync(f.path).includes(Buffer.from("00000000-0000-4000-8000-000000000001"))).toBe(false);
      expect(db.prepare("SELECT credential_id, bytes FROM retired_credential_usage WHERE workspace_id='personal'").all()).toEqual([{ credential_id: "cr_fixture", bytes: 12 }]);
      expect(() => db.prepare("INSERT INTO boards SELECT 'other',created_by,id,slug,title,description,cover,parent_id,is_private,created_at,updated_at FROM boards WHERE id='b_child'").run()).toThrow();
      expect(() => db.prepare("INSERT INTO saves SELECT 'other',created_by,id,board_id,item_id,part,ord,note,saved_at FROM saves").run()).toThrow();
      expect(db.prepare("SELECT title FROM boards WHERE workspace_id='personal' AND id='b_parent'").get()!.title).toBe(`Wave ${wave} sentinel`);
      const itemId=`u_${"b".repeat(32)}`;
      const makeId=`m_${"c".repeat(32)}`;
      const jobId=`g_${"d".repeat(32)}`;
      const other = new Store({workspaceId:"other",userId:owner},db);
      expect(store.getBoard("b_child")?.itemCount).toBe(1);
      expect(store.listSaves("b_child")[0]?.itemId).toBe(itemId);
      expect(store.listMemberships(itemId)).toHaveLength(1);
      expect(listFavoriteIds(store)).toEqual([itemId]);
      const agent = new AgentStore(store);
      expect(agent.listConversations("library")).toHaveLength(1);
      expect(agent.listMessages("c_fixture")[0]?.text).toBe("Sentinel message");
      expect(agent.getJob(jobId)?.status).toBe(wave===2?"success":"failure");
      expect(agent.spentOn("2026-12-08")).toBe(wave);
      expect(new MakeStore(store).get(makeId)?.title).toBe("Sentinel make");
      expect(getMakeVersion(store,makeId,1)?.kind).toBe("fixture");
      expect(getRenderJob(store,`r_${"e".repeat(32)}`)?.status).toBe(wave===2?"done":"failed");
      expect(pillBySlug(store,"sentinel")?.label).toBe("Sentinel pill");
      expect(listRecentSearches(store)[0]?.q).toBe("sentinel");
      expect(getBoardPrefs(store,"b_child").seed).toBe(wave);
      expect(listCredentials(store,"extension")).toEqual([]);
      expect(other.listItems()).toEqual([]);
      expect(other.listBoards()).toEqual([]);
      expect(new AgentStore(other).listConversations("library")).toEqual([]);
      expect(new MakeStore(other).list()).toEqual([]);
    } finally { db.close(); }
  });
  it("rejects colliding legacy personal rows during staged apply without changing source bytes", () => {
    const f = fixture(wave);
    const db = new DatabaseSync(f.path);
    db.prepare("INSERT INTO favorites SELECT 'legacy-other',item_id,created_at FROM favorites").run();
    db.close();
    const original = hash(f.path), frozen=directoryManifest(f.data);
    const r = run(f, "--apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unique constraint/i);
    expect(hash(f.path)).toBe(original);
    expect(directoryManifest(f.data)).toEqual(frozen);
    mkdirSync(evidence, { recursive: true });
    copyFileSync(r.receipt, join(evidence, `wave${wave}-failed-apply.json`));
    expect(JSON.parse(readFileSync(r.receipt,"utf8"))).toMatchObject({ status: "failed", inputHash: original, outputHash: original });
  });
  it("rebuilds keys so logical ids can collide across workspaces and personal ids across actors", () => {
    const f = fixture(wave);
    // Do not overwrite the dedicated apply receipt from the lifecycle test.
    expect(run(f, "--apply").status).toBe(0);
    const db = new DatabaseSync(f.path);
    db.exec("PRAGMA foreign_keys = ON;");
    try {
      const owner = db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
      db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      db.prepare("INSERT INTO users(id,created_at) VALUES ('second-user',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('personal','second-user','member',0,0)").run();
      const clone = (table: string, scope: "workspace" | "user", actor: string) => {
        const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map(row => String(row.name));
        const projection = columns.map(column => column === (scope === "workspace" ? "workspace_id" : actor) ? "?" : `"${column}"`);
        db.prepare(`INSERT INTO "${table}" (${columns.map(c => `"${c}"`).join(",")}) SELECT ${projection.join(",")} FROM "${table}" WHERE workspace_id='personal' AND "${actor}"=? ORDER BY rowid`)
          .run(scope === "workspace" ? "other" : "second-user", owner);
      };
      // Every ledger tenant table is covered by an actual DDL/key assertion.
      expect(Object.keys(TENANT_TABLES).sort()).toEqual([...tables].sort());
      for (const table of tables) {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
        for (const name of ["workspace_id", TENANT_TABLES[table]]) {
          expect(cols.find(c => c.name === name)?.notnull, `${table}.${name}`).toBe(1);
        }
        // Legacy credentials intentionally had no migrated rows.
        if (!["credentials", "credential_usage"].includes(table)) clone(table, "workspace", TENANT_TABLES[table]);
      }
      for (const workspace of ["personal", "other"]) {
        db.prepare("INSERT INTO credentials(workspace_id,user_id,id,kind,name,hash,scopes_json,created_at,expires_at) VALUES (?,?,'cr_same','extension',?,?, '[]','fixture','fixture')")
          .run(workspace,owner,workspace,`fixture-digest-${workspace}`);
        db.prepare("INSERT INTO credential_usage VALUES (?,?,'cr_same','2026-12-08',10)").run(workspace,owner);
      }
      db.prepare("UPDATE boards SET title='Other board sentinel' WHERE workspace_id='other' AND slug='sentinel'").run();
      db.prepare("UPDATE items SET json=json_set(json,'$.title','Other item sentinel') WHERE workspace_id='other'").run();
      for (const table of tables) {
        const a = db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal'`).get()!.n;
        const b = db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='other'`).get()!.n;
        expect(a, table).toBe(b);
        expect(a, table).toBeGreaterThan(0);
      }
      expect(db.prepare("SELECT title FROM boards WHERE workspace_id='other' AND slug='sentinel'").get()!.title).toBe("Other board sentinel");
      expect(db.prepare("SELECT json_extract(json,'$.title') AS title FROM items WHERE workspace_id='other'").get()!.title).toBe("Other item sentinel");
      const personal = ["favorites", "pills", "recent_searches", "board_prefs", "agent_conversations", "agent_messages"] as const;
      for (const table of personal) {
        clone(table, "user", "user_id");
        expect(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal' AND user_id='second-user'`).get()!.n, table).toBe(1);
      }
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });

  it("refuses an unknown phase without changing source bytes", () => {
    const f = fixture(wave), original = hash(f.path);
    expect(run(f, "--apply", ["--phase", "store"]).status).not.toBe(0);
    expect(hash(f.path)).toBe(original);
  });
});

it("preserves pre-existing slice 1 identity and never creates a second owner on migration", () => {
  const f = fixture(3);
  const db = new DatabaseSync(f.path);
  db.exec(IDENTITY_SCHEMA);
  const owner = ensurePersonalOwner({ db });
  const token = signInGoogle({ db }, "pre-existing-subject", "owner@example.test", "owner@example.test", null);
  expect(readAuthSession({ db }, token)?.userId).toBe(owner.userId);
  db.close();
  copyFileSync(f.path, join(f.before,"stash.db"));
  expect(run(f,"--apply").status).toBe(0);
  expect(run(f,"--verify",["--before",f.before]).status).toBe(0);
  const migrated = new DatabaseSync(f.path);
  try {
    expect(migrated.prepare("SELECT count(*) AS n FROM users").get()!.n).toBe(1);
    expect(migrated.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id).toBe(owner.userId);
    expect(migrated.prepare("SELECT user_id FROM identities WHERE subject='pre-existing-subject'").get()!.user_id).toBe(owner.userId);
  } finally { migrated.close(); }
});

describe.each([{wave:2,journal:"wal" as const},{wave:3,journal:"wal-uncheckpointed" as const}])("WAL migration $wave ($journal)",({wave,journal})=>{
  it("dry-run, apply, verify and re-apply preserve the frozen input and all WAL rows",()=>{
    const f=fixture(wave,journal), before=directoryManifest(f.before), input=directoryManifest(f.data);
    if (journal==="wal-uncheckpointed") {
      expect(Object.keys(input)).toContain("stash.db-wal");
      // The main file alone does not even contain the committed schema: the rows are in the WAL.
      const mainOnly=join(f.dir,"main-only.db"); copyFileSync(f.path,mainOnly);
      const db=new DatabaseSync(mainOnly,{readOnly:true});
      try { expect(db.prepare("SELECT name FROM sqlite_master WHERE name='boards'").get()).toBeUndefined(); }
      finally { db.close(); }
    }
    expect(success(run(f,"--dry-run"),"dry-run").status).toBe("dry-run");
    expect(directoryManifest(f.data)).toEqual(input);
    expect(directoryManifest(f.before)).toEqual(before);
    const applied=success(run(f,"--apply"),"apply");
    expect(applied.tables.boards).toMatchObject({before:2,after:2});
    expect(applied.tables.items).toMatchObject({before:1,after:1});
    const migrated=directoryManifest(f.data);
    expect(Object.keys(migrated)).toEqual(["stash.db"]);
    expect(success(run(f,"--verify",["--before",f.before]),"verify").status).toBe("verified");
    expect(directoryManifest(f.data)).toEqual(migrated);
    expect(directoryManifest(f.before)).toEqual(before);
    expect(success(run(f,"--apply"),"reapply").status).toBe("already-applied");
    expect(directoryManifest(f.data)).toEqual(migrated);
    const db=new DatabaseSync(f.path,{readOnly:true});
    try { expect(db.prepare("SELECT title FROM boards WHERE id='b_parent'").get()!.title).toBe(`Wave ${wave} sentinel`); }
    finally { db.close(); }
  });
  it("verifies against an untouched WAL before snapshot",()=>{
    // Migrate an identical rollback-journal fixture, then verify using a distinct WAL-shaped before input.
    const migrated=fixture(wave), wal=fixture(wave,journal);
    expect(run(migrated,"--apply").status).toBe(0);
    const before=directoryManifest(wal.before), data=directoryManifest(migrated.data);
    expect(run(migrated,"--verify",["--before",wal.before]).status).toBe(0);
    expect(directoryManifest(wal.before)).toEqual(before);
    expect(directoryManifest(migrated.data)).toEqual(data);
  });
  it("failed apply preserves all WAL files and bytes",()=>{
    const f=fixture(wave,journal,"collision"), input=directoryManifest(f.data);
    const result=run(f,"--apply");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unique constraint/i);
    expect(directoryManifest(f.data)).toEqual(input);
    mkdirSync(evidence,{recursive:true});
    copyFileSync(result.receipt,join(evidence,`wave${wave}-${journal}-failed-apply.json`));
  });
});

it("reports orphan table and primary-row keys, without row payload, in stderr and failed receipt",()=>{
  const f=fixture(2,"rollback","orphan"), input=directoryManifest(f.data);
  const r=run(f,"--apply");
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("saves");
  expect(r.stderr).toContain("s_orphan");
  expect(r.stderr).not.toContain("private-note-sentinel");
  const receipt=readFileSync(r.receipt,"utf8");
  mkdirSync(evidence,{recursive:true});
  copyFileSync(r.receipt,join(evidence,"orphan-failed-apply.json"));
  expect(receipt).toContain("saves");
  expect(receipt).toContain("s_orphan");
  expect(receipt).not.toContain("private-note-sentinel");
  expect(directoryManifest(f.data)).toEqual(input);
});

it("cleans only marked stale migration directories on restart",()=>{
  const f=fixture(2);
  const stale=join(f.data,".migration-stale"), unrelated=join(f.data,".migration-unrelated");
  mkdirSync(stale,{mode:0o700}); mkdirSync(unrelated);
  writeFileSync(join(stale,".stash-workspace-migration.json"),JSON.stringify({format:"stash-workspace-migration-v1",source:f.path,pid:2147483647,phase:"building"}));
  writeFileSync(join(stale,"legacy-copy"),"synthetic");
  writeFileSync(join(unrelated,"untouched"),"fixture");
  expect(run(f,"--dry-run").status).toBe(0);
  expect(existsSync(stale)).toBe(true);
  expect(run(f,"--apply").status).toBe(0);
  expect(existsSync(stale)).toBe(false);
  expect(readFileSync(join(unrelated,"untouched"),"utf8")).toBe("fixture");
});

describe.each([{wave:2,journal:"rollback" as const},{wave:3,journal:"wal-uncheckpointed" as const}])("swap failure $journal",({wave,journal})=>{
  it("never calls a pending swap applied, and restores source bytes on rename failure",()=>{
    const f=fixture(wave,journal), input=directoryManifest(f.data);
    const preload=join(f.dir,"fail-swap.mjs"), observed=join(f.dir,"observed.json");
    writeFileSync(preload,`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const original=fs.renameSync;
      fs.renameSync=(src,dest)=>{
        if(dest===${JSON.stringify(f.path)}&&String(src).includes(".migration-")){
          fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({receipt:JSON.parse(fs.readFileSync(${JSON.stringify(join(f.dir,"apply.json"))},"utf8")).status,mode:fs.statSync(new URL("file://"+src).pathname.split("/").slice(0,-1).join("/")).mode&0o777}));
          throw Error("simulated swap failure");
        }
        return original(src,dest);
      };
      syncBuiltinESMExports();
    `);
    const r=run(f,"--apply",[],preload);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("simulated swap failure");
    expect(JSON.parse(readFileSync(observed,"utf8"))).toMatchObject({receipt:"swapping",mode:0o700});
    expect(directoryManifest(f.data)).toEqual(input);
    expect(JSON.parse(readFileSync(r.receipt,"utf8")).status).toBe("failed");
    mkdirSync(evidence,{recursive:true});
    copyFileSync(r.receipt,join(evidence,`wave${wave}-${journal}-swap-failure.json`));
  });
});

it("recovers a process interrupted between moving WAL sidecars and swapping the main file",()=>{
  const f=fixture(3,"wal-uncheckpointed"), input=directoryManifest(f.data), preload=join(f.dir,"interrupt.mjs");
  writeFileSync(preload,`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      if(dest===${JSON.stringify(f.path)}&&String(src).includes(".migration-"))process.exit(91);
      return rename(src,dest);
    };
    syncBuiltinESMExports();
  `);
  expect(run(f,"--apply",[],preload).status).toBe(91);
  expect(readdirSync(f.data).some(n=>n.startsWith(".migration-"))).toBe(true);
  const interrupted=directoryManifest(f.data);
  expect(run(f,"--dry-run").status).not.toBe(0);
  expect(directoryManifest(f.data)).toEqual(interrupted);
  expect(run(f,"--apply").status).toBe(0);
  expect(run(f,"--verify",["--before",f.before]).status).toBe(0);
});

it("reclaims a completed swap interrupted before the final receipt without replaying the old WAL",()=>{
  const f=fixture(3,"wal-uncheckpointed"), before=directoryManifest(f.before), preload=join(f.dir,"after-swap.mjs");
  writeFileSync(preload,`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      if(dest===${JSON.stringify(f.path)}&&String(src).includes(".migration-")) { rename(src,dest); process.exit(92); }
      return rename(src,dest);
    };
    syncBuiltinESMExports();
  `);
  const first=run(f,"--apply",[],preload);
  expect(first.status).toBe(92);
  expect(JSON.parse(readFileSync(first.receipt,"utf8")).status).toBe("swapping");
  expect(success(run(f,"--apply"),"recovered-swap").status).toBe("already-applied");
  expect(Object.keys(directoryManifest(f.data))).toEqual(["stash.db"]);
  expect(run(f,"--verify",["--before",f.before]).status).toBe(0);
  expect(directoryManifest(f.before)).toEqual(before);
});

it("rolls back an otherwise successful WAL swap if publishing the applied receipt fails",()=>{
  const f=fixture(3,"wal-uncheckpointed"), input=directoryManifest(f.data), preload=join(f.dir,"fail-receipt.mjs");
  writeFileSync(preload,`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      if(dest===${JSON.stringify(join(f.dir,"apply.json"))}&&JSON.parse(fs.readFileSync(src,"utf8")).status==="applied")throw Error("simulated receipt failure");
      return rename(src,dest);
    };
    syncBuiltinESMExports();
  `);
  const r=run(f,"--apply",[],preload);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("simulated receipt failure");
  expect(directoryManifest(f.data)).toEqual(input);
  expect(JSON.parse(readFileSync(r.receipt,"utf8")).status).toBe("failed");
  mkdirSync(evidence,{recursive:true});
  copyFileSync(r.receipt,join(evidence,"wal-receipt-failure.json"));
});

it.each(["rollback","wal"] as const)("refuses --apply while another process holds an idle connection (%s), and leaves the source untouched",async journal=>{
  const f=fixture(3,journal);
  // The holder opens the source the way a running web, sync or savee-sync process does, then stays idle.
  const holder=spawn(process.execPath,["-e",`
    const {DatabaseSync}=require("node:sqlite");
    const db=new DatabaseSync(process.argv[1]);
    db.prepare("SELECT count(*) FROM boards").get();
    console.log("ready");
    setInterval(()=>{},1000);
  `,f.path],{stdio:["ignore","pipe","inherit"]});
  try {
    await new Promise<void>((resolve,reject)=>{
      holder.stdout.once("data",()=>resolve());
      holder.once("exit",code=>reject(new Error(`holder exited ${code}`)));
    });
    const input=directoryManifest(f.data);
    const refused=run(f,"--apply");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(`open in another process (pid ${holder.pid})`);
    expect(refused.stderr).toMatch(/stop the web, sync and savee-sync services/);
    expect(directoryManifest(f.data)).toEqual(input);
    expect(readdirSync(f.data).filter(name=>name.startsWith(".migration-"))).toEqual([]);
    // A dry run changes nothing, so it stays allowed with a holder.
    expect(run(f,"--dry-run").status).toBe(0);
    expect(directoryManifest(f.data)).toEqual(input);
  } finally {
    holder.kill("SIGKILL");
    await new Promise(resolve=>holder.once("exit",resolve));
  }
  // With the holder gone the same source migrates.
  expect(run(f,"--apply").status,"apply after the holder exits").toBe(0);
});

function storePhase(f:ReturnType<typeof fixture>,action:string,extra:string[]=[],preload?:string) {
  return spawnSync(process.execPath,[...(preload?["--import",preload]:[]),cli,action,"--phase","store","--data",f.data,...extra],{encoding:"utf8"});
}
function storeFixture(wave:number,journal:Journal="rollback"){
  const f=fixture(wave,journal);
  expect(run(f,"--apply").status).toBe(0);
  const media=join(f.data,"store"), before=join(f.dir,"pre-store");
  const file="u_"+"a".repeat(32)+".png", makeId="m_"+"c".repeat(32), setId="wr_"+"d".repeat(16);
  const png=Buffer.from([137,80,78,71,0,0,0,0,73,69,78,68,174,66,96,130]);
  const makeRel=`makes/${makeId}/export-fixture.png`;
  mkdirSync(join(media,"uploads"),{recursive:true});
  mkdirSync(join(media,"makes",makeId),{recursive:true});
  mkdirSync(join(media,"web-refs",setId),{recursive:true});
  writeFileSync(join(media,"uploads",file),png);
  writeFileSync(join(media,makeRel),png);
  writeFileSync(join(media,"web-refs",setId+".json"),JSON.stringify({id:setId,source:"inspo",q:"fixture",used:"fixture",coverage:"none",results:[],createdAt:"2026-12-08T00:00:00.000Z"}));
  writeFileSync(join(media,"web-refs",setId,"0.png"),png);
  const seed=new DatabaseSync(f.path);
  seed.prepare("UPDATE items SET json=json_set(json,'$.cover',json(?))").run(JSON.stringify({media:{root:"store",path:"uploads/"+file},width:1,height:1}));
  seed.prepare("UPDATE makes SET json=json(?)").run(JSON.stringify({outputs:[{kind:"png",media:{root:"store",path:makeRel},width:1,height:1,bytes:png.length,rev:1,createdAt:"2026-12-08T00:00:00.000Z"}],madeFrom:[],spec:null}));
  seed.close();
  if(journal==="wal-uncheckpointed") {
    const walSeed=join(f.dir,"tables-wal.db");
    copyFileSync(f.path,walSeed);
    const db=new DatabaseSync(walSeed);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE boards SET title=title||' WAL';");
    copySnapshot(walSeed,f.data);
    db.close();
  }
  mkdirSync(before);copySnapshot(f.path,before);
  cpSync(media,join(before,"store"),{recursive:true});
  return {...f,media,storeBefore:before,file};
}
describe.each([{wave:2,journal:"rollback" as const},{wave:3,journal:"wal-uncheckpointed" as const}])("store phase wave $wave",({wave,journal})=>{
  it("publishes additive media and a marker, verifies, and reapplies without changes",()=>{
    const f=storeFixture(wave,journal);
    const input=directoryManifest(f.data), before=directoryManifest(f.storeBefore);
    const dry=storePhase(f,"--dry-run");
    expect(dry.status,dry.stderr).toBe(0);
    expect(directoryManifest(f.data)).toEqual(input);
    const applied=storePhase(f,"--apply");
    expect(applied.status,applied.stderr).toBe(0);
    expect(hash(join(f.media,"workspaces","personal","uploads",f.file))).toBe(hash(join(f.media,"uploads",f.file)));
    const output=directoryManifest(f.data);
    const verify=storePhase(f,"--verify",["--before",f.storeBefore]);
    expect(verify.status,verify.stderr).toBe(0);
    const reapply=storePhase(f,"--apply");
    expect(reapply.status,reapply.stderr).toBe(0);
    expect(JSON.parse(reapply.stdout).status).toBe("already-applied");
    expect(JSON.parse(applied.stdout).registry).toEqual({uploads:1,sets:1,references:2,missingReferences:[]});
    expect(directoryManifest(f.data)).toEqual(output);
    expect(directoryManifest(f.storeBefore)).toEqual(before);
    mkdirSync(evidence,{recursive:true});
    writeFileSync(join(evidence,`store-wave${wave}.log`),dry.stdout+applied.stdout+verify.stdout+reapply.stdout);
  });
});

describe("store phase recovery",()=>{
  for(const phase of ["copy","space","publish","db-rename"] as const) it("caught "+phase+" failure leaves the input unchanged",()=>{
    const f=storeFixture(2), input=directoryManifest(f.data);
    const preload=join(f.dir,"fault.mjs");
    writeFileSync(preload,`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const origCopy=fs.copyFileSync,origRename=fs.renameSync;let copied=0;
      const phase=${JSON.stringify(phase)},publish=${JSON.stringify(join(f.media,"workspaces"))},db=${JSON.stringify(f.path)};
      if(phase==="space") fs.statfsSync=()=>({bavail:0n,bsize:4096n});
      fs.copyFileSync=(src,dest,...args)=>{
        if(phase==="copy"&&String(dest).includes(".store-media-")&&++copied===2) throw Error("injected copy failure");
        return origCopy(src,dest,...args);
      };
      fs.renameSync=(src,dest)=>{
        if((phase==="publish"&&dest===publish)||(phase==="db-rename"&&dest===db)) throw Error("injected rename failure");
        return origRename(src,dest);
      };
      syncBuiltinESMExports();
    `);
    const r=storePhase(f,"--apply",[],preload);
    expect(r.status).not.toBe(0);
    expect(directoryManifest(f.data)).toEqual(input);
  });
  for(const cut of ["before-publish","before-marker","after-marker"] as const) it("recovers a hard kill "+cut,()=>{
    const f=storeFixture(3,"wal-uncheckpointed");
    const preload=join(f.dir,"kill.mjs");
    writeFileSync(preload,`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const rename=fs.renameSync,cut=${JSON.stringify(cut)},db=${JSON.stringify(f.path)},publish=${JSON.stringify(join(f.media,"workspaces"))};
      fs.renameSync=(src,dest)=>{
        if((cut==="before-publish"&&dest===publish)||(cut==="before-marker"&&dest===db)) process.kill(process.pid,"SIGKILL");
        const value=rename(src,dest);
        if(cut==="after-marker"&&dest===db) process.kill(process.pid,"SIGKILL");
        return value;
      };
      syncBuiltinESMExports();
    `);
    const r=storePhase(f,"--apply",[],preload);
    expect(r.signal).toBe("SIGKILL");
    const interrupted=directoryManifest(f.data);
    expect(storePhase(f,"--dry-run").status).not.toBe(0);
    expect(directoryManifest(f.data)).toEqual(interrupted);
    const resumed=storePhase(f,"--apply");
    expect(resumed.status,resumed.stderr).toBe(0);
    expect(storePhase(f,"--verify",["--before",f.storeBefore]).status).toBe(0);
  });
  it("refuses a database with an idle holder",()=>{
    const f=storeFixture(2), db=new DatabaseSync(f.path), before=directoryManifest(f.data);
    try {
      const r=storePhase(f,"--apply");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/open in another process/);
      expect(directoryManifest(f.data)).toEqual(before);
    } finally {db.close();}
  });
});
it("refuses unknown publication and unresolved rollback journal without changing inputs",()=>{
  const f=storeFixture(2);
  const workspace=join(f.media,"workspaces");mkdirSync(workspace);
  writeFileSync(join(workspace,"unknown"),"fixture");
  let input=directoryManifest(f.data);
  expect(storePhase(f,"--apply").status).not.toBe(0);
  expect(directoryManifest(f.data)).toEqual(input);
  rmSync(workspace,{recursive:true});
  writeFileSync(f.path+"-journal","synthetic pending rollback");
  input=directoryManifest(f.data);
  expect(storePhase(f,"--dry-run").status).not.toBe(0);
  expect(storePhase(f,"--apply").status).not.toBe(0);
  expect(directoryManifest(f.data)).toEqual(input);
});
it("rolls back store publication if writing the requested receipt fails",()=>{
  const f=storeFixture(3,"wal-uncheckpointed"), input=directoryManifest(f.data);
  const target=join(f.dir,"store-receipt.json"), preload=join(f.dir,"receipt-fault.mjs");
  writeFileSync(preload,`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const rename=fs.renameSync;
    fs.renameSync=(src,dest)=>{
      if(dest===${JSON.stringify(target)}&&JSON.parse(fs.readFileSync(src,"utf8")).status==="applied") throw Error("injected receipt failure");
      return rename(src,dest);
    };
    syncBuiltinESMExports();
  `);
  const r=storePhase(f,"--apply",["--receipt",target],preload);
  expect(r.status).not.toBe(0);
  expect(directoryManifest(f.data)).toEqual(input);
  expect(JSON.parse(readFileSync(target,"utf8")).status).toBe("failed");
});

it("a killed store dry run leaves both input roots unchanged and can be rerun",()=>{
  const f=storeFixture(3,"wal-uncheckpointed"), input=directoryManifest(f.data);
  const temp=join(f.dir,"private-dry-runs");
  mkdirSync(temp,{mode:0o700});
  vi.stubEnv("TMPDIR",temp);
  const preload=join(f.dir,"kill-dry-run.mjs");
  writeFileSync(preload,`
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const copy=fs.copyFileSync, root=${JSON.stringify(f.media+"/")};
    let copied=0;
    fs.copyFileSync=(src,dest,...args)=>{
      const result=copy(src,dest,...args);
      if(String(src).startsWith(root)&&++copied===2) process.kill(process.pid,"SIGKILL");
      return result;
    };
    syncBuiltinESMExports();
  `);
  const killed=storePhase(f,"--dry-run",[],preload);
  expect(killed.signal).toBe("SIGKILL");
  expect(directoryManifest(f.data)).toEqual(input);
  const dry=storePhase(f,"--dry-run");
  expect(dry.status,dry.stderr).toBe(0);
  expect(directoryManifest(f.data)).toEqual(input);
  const applied=storePhase(f,"--apply");
  expect(applied.status,applied.stderr).toBe(0);
});

it("names unmatched stage entries on apply and leaves them for the operator",()=>{
  const f=storeFixture(2);
  const mediaStage=join(f.media,".store-media-orphan"), dbStage=join(f.data,".store-db-orphan");
  for(const dir of [mediaStage,dbStage]) {
    mkdirSync(dir,{mode:0o700});
    writeFileSync(join(dir,"fixture"),"retain me");
  }
  const input=directoryManifest(f.data), result=storePhase(f,"--apply");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(mediaStage);
  expect(result.stderr).toContain(dbStage);
  expect(result.stderr).toContain("move the named entries to a recovery directory outside --data and --store");
  expect(result.stderr).toContain("rerun the same --apply command");
  expect(directoryManifest(f.data)).toEqual(input);
});
