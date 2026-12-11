import { expect, it } from "vitest";
import { AgentStore, ensurePersonalOwner, openIdentityStore, runInTransaction, Store } from "../src";
import { applyGenerationFollowSchema, GENERATION_FOLLOW_VERSION, verifyGenerationFollowSchema } from "../src/generation-follow";

it("adds a recovery table and receipt without changing any existing job", () => {
  const identity = openIdentityStore(":memory:");
  const db = identity.db;
  try {
    const scope = ensurePersonalOwner(identity);
    const agent = new AgentStore(new Store(scope, db));
    const now = new Date().toISOString();
    const job = agent.putJob({
      id: "g_" + "1".repeat(32), itemId: "u_" + "1".repeat(32),
      status: "in_progress", mode: "generate", provider: "mock", model: "mock-image-1",
      prompt: "synthetic", sources: [], credits: 1, canvasId: null, nodeId: null,
      requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now,
    });
    // Synthetic old-release layout: no follow table/receipt yet. Existing jobs are byte-for-byte unchanged.
    db.exec("DROP TABLE generation_follow");
    db.prepare("DELETE FROM schema_migrations WHERE version=?").run(GENERATION_FOLLOW_VERSION);
    const before = db.prepare("SELECT * FROM generation_jobs").all();
    expect(() => agent.requireGenerationFollow()).toThrow();
    runInTransaction(db, () => applyGenerationFollowSchema(db));
    verifyGenerationFollowSchema(db);
    runInTransaction(db, () => applyGenerationFollowSchema(db));
    expect(db.prepare("SELECT * FROM generation_jobs").all()).toEqual(before);
    expect(agent.getJob(job.id)).toEqual(job);
    const context = { boardId: null, state: null, origin: "server" as const, sourceRights: [] };
    agent.putFollowContext(job.id, context);
    expect(agent.getFollowContext(job.id)).toEqual(context);
    expect(db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=?").get(GENERATION_FOLLOW_VERSION)?.n).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, copyFileSync, rmSync, existsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";

it.each(["wal", "wal-uncheckpointed"])("F4: %s dry-run and verify preserve the frozen byte set", async journal => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const dir=mkdtempSync(join(realpathSync(tmpdir()),"follow-migrate-")), data=join(dir,"candidate"), temp=join(dir,"staging");
  mkdirSync(data);mkdirSync(temp);
  const seed=join(dir,"seed.db"), path=join(data,"stash.db");
  const identity=openIdentityStore(":memory:");
  try {
    ensurePersonalOwner(identity);
    await backup(identity.db,seed);
    const writer=new DatabaseSync(seed);
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; DROP TABLE generation_follow;");
      writer.prepare("DELETE FROM schema_migrations WHERE version=?").run(GENERATION_FOLLOW_VERSION);
      if (journal==="wal-uncheckpointed") {
        for (const suffix of ["","-wal","-shm"]) if(existsSync(seed+suffix)) copyFileSync(seed+suffix,path+suffix);
      }
    } finally { writer.close(); }
    if(journal==="wal") copyFileSync(seed,path);
    const manifest=()=>Object.fromEntries(readdirSync(data).sort().map(name=>[name,createHash("sha256").update(readFileSync(join(data,name))).digest("hex")]));
    const mtimes=()=>[data,...readdirSync(data).sort().map(name=>join(data,name))].map(file=>statSync(file).mtimeMs);
    const run=(flag:string)=>{
      const receipt=join(dir,flag.slice(2)+".json");
      const r=spawnSync(process.execPath,[join(root,"tools/workspaces/migrate.mjs"),"--phase","generation-follow","--data",data,flag,"--receipt",receipt],{encoding:"utf8",env:{...process.env,TMPDIR:temp,TMP:temp,TEMP:temp}});
      expect(r.status,r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    const checkReadOnly=(flag:string,status:string)=>{
      // Pin the directory mtime so a transient stage is detected even on a coarse filesystem.
      utimesSync(data,1,1);
      const before=manifest(), times=mtimes();
      expect(run(flag).status).toBe(status);
      expect(manifest()).toEqual(before);
      expect.soft(mtimes(),flag).toEqual(times);
      expect(readdirSync(temp)).toEqual([]);
    };
    const before=manifest();
    checkReadOnly("--dry-run","dry-run");
    const applied=run("--apply");
    expect(applied.status).toBe("applied");
    expect(applied.inputFiles).toEqual(before);
    // Force the newly migrated DB back into WAL mode for verification too, with a frozen live WAL copy.
    const verifySeed=join(dir,"verify-seed.db");
    copyFileSync(path,verifySeed);
    const verifyWriter=new DatabaseSync(verifySeed);
    try {
      verifyWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=123;");
      if(journal==="wal-uncheckpointed") {
        for(const suffix of ["","-wal","-shm"]) if(existsSync(verifySeed+suffix)) copyFileSync(verifySeed+suffix,path+suffix);
      }
    } finally { verifyWriter.close(); }
    if(journal==="wal") copyFileSync(verifySeed,path);
    const after=manifest();
    checkReadOnly("--verify","verified");
    expect(run("--apply").status).toBe("already-applied");
    expect(manifest()).toEqual(after);
  } finally { identity.db.close();rmSync(dir,{recursive:true,force:true}); }
}, 20000);

it.each([false,true])("restores the original DB and finalizes the failed receipt (cleanup error: %s)", async cleanupError=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),"follow-rollback-")), data=join(dir,"candidate"), path=join(data,"stash.db");
  const receipt=join(dir,"apply.json"), preload=join(dir,"fault.mjs"), observed=join(dir,"swap.json");
  const cli=fileURLToPath(new URL("../../../tools/workspaces/migrate.mjs",import.meta.url));
  const identity=openIdentityStore(":memory:");
  try {
    mkdirSync(data);
    identity.db.exec("DROP TABLE generation_follow");
    identity.db.prepare("DELETE FROM schema_migrations WHERE version=?").run(GENERATION_FOLLOW_VERSION);
    await backup(identity.db,path);
    const original=readFileSync(path);
    writeFileSync(preload,`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { dirname } from "node:path";
      const { openSync, fsyncSync, renameSync, rmSync }=fs;
      const files=new Map(), synced=new Set();
      const path=${JSON.stringify(path)}, receipt=${JSON.stringify(receipt)};
      let stage;
      fs.openSync=(file,...args)=>{
        const fd=openSync(file,...args);
        files.set(fd,file);
        return fd;
      };
      fs.fsyncSync=fd=>{
        synced.add(files.get(fd));
        return fsyncSync(fd);
      };
      fs.renameSync=(src,dest)=>{
        if(dest===path&&dirname(src).endsWith("/source")){
          stage=dirname(dirname(src));
          fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
            fileSynced:synced.has(src), dirSynced:synced.has(dirname(src)),
            status:JSON.parse(fs.readFileSync(receipt,"utf8")).status,
          }));
        }
        if(dest===receipt&&JSON.parse(fs.readFileSync(src,"utf8")).status==="applied") throw Error("simulated final receipt failure");
        return renameSync(src,dest);
      };
      fs.rmSync=(file,...args)=>{
        if(${cleanupError}&&file===stage) throw Error("simulated staging cleanup failure");
        return rmSync(file,...args);
      };
      syncBuiltinESMExports();
    `);
    const result=spawnSync(process.execPath,["--import",preload,cli,"--phase","generation-follow","--data",data,"--apply","--receipt",receipt],{encoding:"utf8"});
    expect(result.status).toBe(1);
    expect.soft(result.stderr).toContain("migration failed: simulated final receipt failure");
    expect.soft(JSON.parse(readFileSync(observed,"utf8"))).toEqual({fileSynced:true,dirSynced:true,status:"swapping"});
    expect.soft(JSON.parse(readFileSync(receipt,"utf8")).status).toBe("failed");
    expect(readFileSync(path)).toEqual(original);
    if (!cleanupError) expect(readdirSync(data)).toEqual(["stash.db"]);
  } finally { identity.db.close();rmSync(dir,{recursive:true,force:true}); }
}, 20000);

it("F6: Google maintenance terminalizes accepted jobs, keeps spend and revokes job-grant authority", async () => {
  const { recoverJobsBeforeServing, mintSyncGrant, checkSyncGrant } = await import("../src");
  const identity=openIdentityStore(":memory:");
  try {
    const scope=ensurePersonalOwner(identity), store=new Store(scope,identity.db), agent=new AgentStore(store);
    store.registerCanvas("one","One");
    const now=new Date().toISOString(), id="g_"+"a".repeat(32);
    agent.putJob({id,status:"in_progress",mode:"generate",provider:"mock",model:"mock-image-1",prompt:"fixture",sources:[],
      credits:1,itemId:"u_"+"b".repeat(32),canvasId:"one",nodeId:null,providerJobId:"mock:accepted:1:1:ok",requestedBy:"user",
      errorCode:null,createdAt:now,updatedAt:now});
    agent.recordSpend(id,"mock",1,now.slice(0,10));
    const grant=mintSyncGrant(identity,{...scope,canvasId:"one",sessionId:null,jobId:id,purpose:"job"},"google")!;
    expect(checkSyncGrant(identity,grant.token,"google")).not.toBeNull();
    recoverJobsBeforeServing(identity);
    expect(agent.getJob(id)).toMatchObject({status:"failure",outcome:"unknown"});
    expect(identity.db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(id)?.credits).toBe(1);
    expect(checkSyncGrant(identity,grant.token,"google",false)).toBeNull();
  } finally { identity.db.close(); }
});
