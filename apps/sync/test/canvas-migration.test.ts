import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync,mkdtempSync,readFileSync,copyFileSync,readdirSync,writeFileSync } from "node:fs";
import { dirname,join,resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach,expect,it,vi } from "vitest";
import * as Y from "yjs";
import { IDENTITY_SCHEMA } from "../../../packages/data/src/auth-schema";
import { WORKSPACE_SCHEMA,TABLES_PHASE_VERSION,STORE_PHASE_VERSION } from "../../../packages/data/src/workspace-schema";
import { ensurePersonalOwnerRow } from "../../../packages/data/src/personal-owner";

// Each test blocks its worker in spawnSync; under the full check the file runs past 60 s and vitest's task report
// to the main process times out ("Timeout calling onTaskUpdate", exit 1 with every test green). Give the loop a turn.
afterEach(()=>new Promise<void>(r=>setTimeout(r,20)));
// Alone a test takes 1 to 8 s; beside the web suite one took 33 s (Gate 1 check, 2026-12-11).
vi.setConfig({testTimeout:60_000});

const sha=(file:string)=>createHash("sha256").update(readFileSync(file)).digest("hex");
function fixture(wave:string,orphan=false,wal:"none"|"canvas"|"both"="none"){
  const root=mkdtempSync(join(dirname(process.env.STASH_DB!),"canvas-phase-"+wave+"-"));
  const data=join(root,"data"),before=join(root,"before"),tmp=join(root,"tmp");
  for(const dir of [data,before,tmp])mkdirSync(dir,{recursive:true});
  const stash=new DatabaseSync(join(data,"stash.db"));
  if(wal==="both")stash.exec("PRAGMA journal_mode=WAL");
  stash.exec(IDENTITY_SCHEMA+WORKSPACE_SCHEMA);
  const owner=ensurePersonalOwnerRow(stash,1);
  for(const version of [TABLES_PHASE_VERSION,STORE_PHASE_VERSION])stash.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(version,"old","old-digest","owner@example.test");
  stash.prepare(`INSERT INTO makes(workspace_id,created_by,id,canvas_id,frame_id,make_type,title,json,created_at,updated_at)
    VALUES ('personal',?,'make',?,'frame','site','Title','{}','old','old')`).run(owner,orphan?"missing":"c1");
  stash.prepare("INSERT INTO make_versions VALUES ('personal',?,'make',1,'fixture','{}','old')").run(owner);
  stash.prepare("INSERT INTO render_jobs(workspace_id,requester_id,id,make_id,status,progress,created_at,updated_at) VALUES ('personal',?,'render','make','done',1,'old','old')").run(owner);
  stash.close();
  const canvas=new DatabaseSync(join(data,"canvas.db"));
  if(wal!=="none")canvas.exec("PRAGMA journal_mode=WAL");
  canvas.exec("CREATE TABLE doc_updates(seq INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,data BLOB NOT NULL,created_at INTEGER NOT NULL); CREATE INDEX doc_updates_name ON doc_updates(name,seq)");
  const doc=new Y.Doc();doc.getMap("meta").set("title","Title "+wave);doc.getText("body").insert(0,"old");
  const first=Y.encodeStateAsUpdate(doc);doc.getText("body").delete(0,3);doc.getText("body").insert(0,"new");
  const sub=new Y.Doc();sub.getText("body").insert(0,"sub");
  const stmt=canvas.prepare("INSERT INTO doc_updates(seq,name,data,created_at) VALUES (?,?,?,?)");
  stmt.run(1,"project:c1",first,10);stmt.run(7,"project:c1",Y.encodeStateAsUpdate(doc),12);stmt.run(11,"project:c1:doc:abcdefgh",Y.encodeStateAsUpdate(sub),15);
  canvas.close();doc.destroy();sub.destroy();
  for(const name of ["stash.db","canvas.db"])copyFileSync(join(data,name),join(before,name));
  const hashes=()=>["stash.db","canvas.db"].map(n=>sha(join(data,n)));
  const run=(mode:string,label:string,extra:string[]=[])=>spawnSync(process.execPath,[resolve("../../tools/workspaces/migrate.mjs"),"--phase","canvas","--data",data,mode,"--receipt",join(root,label+".json"),...extra],{encoding:"utf8",env:{...process.env,TMPDIR:tmp}});
  return {root,data,before,hashes,run};
}
it.each(["33e0759","be7652b"])("migrates synthetic %s with identical rows, verified receipt and no-op",wave=>{
  const f=fixture(wave),original=f.hashes();
  for(const [mode,label] of [["--dry-run","dry"],["--apply","apply"],["--verify","verify"],["--apply","again"]]){
    const result=f.run(mode!,label!);
    expect(result.status,result.stderr).toBe(0);
    const receipt=JSON.parse(readFileSync(join(f.root,label+".json"),"utf8"));
    expect(receipt.status).toBe(({dry:"dry-run",apply:"applied",verify:"verified",again:"already-applied"}as Record<string,string>)[label!]);
    if(label==="dry")expect(f.hashes()).toEqual(original);
  }
  const db=new DatabaseSync(join(f.data,"canvas.db"),{readOnly:true});
  expect(db.prepare("SELECT seq,name,created_at FROM doc_updates ORDER BY seq").all()).toEqual([
    {seq:1,name:"workspace:personal:project:c1",created_at:10},{seq:7,name:"workspace:personal:project:c1",created_at:12},
    {seq:11,name:"workspace:personal:project:c1:doc:abcdefgh",created_at:15},
  ]);db.close();
});
const dbNames=["stash.db","canvas.db"] as const;
const sidecars=(dir:string)=>readdirSync(dir,{encoding:"utf8",recursive:true}).filter(name=>/-(wal|shm)$/.test(name));
function assertWalHeader(f:ReturnType<typeof fixture>,wal:"canvas"|"both"){
  expect(dbNames.map(name=>readFileSync(join(f.data,name)).subarray(18,20).toString("hex")))
    .toEqual([wal==="both"?"0202":"0101","0202"]);
  expect(sidecars(f.data)).toEqual([]);
  expect(sidecars(f.before)).toEqual([]);
}
function assertLegacyHashes(f:ReturnType<typeof fixture>,original:string[]){
  const record=JSON.parse(readFileSync(join(f.data,".stash-canvas-migration.json"),"utf8"));
  expect.soft(dbNames.map(name=>sha(record.backups[name]))).toEqual(original);
  expect.soft(dbNames.map(name=>sha(join(f.before,name)))).toEqual(original);
}
it.each(["canvas","both"] as const)("migrates checkpointed WAL input (%s) without leaving sidecars or changing legacy bytes",wal=>{
  const f=fixture("wal-"+wal,false,wal),original=f.hashes();
  assertWalHeader(f,wal);
  let published:string[]|undefined;
  for(const [mode,label,status] of [["--dry-run","dry","dry-run"],["--apply","apply","applied"],["--verify","verify","verified"],["--apply","again","already-applied"]]){
    const result=f.run(mode!,label!,label==="verify"?["--before",f.before]:[]);
    expect.soft(result.status,label+": "+result.stderr).toBe(0);
    expect.soft(sidecars(f.data),label+" data root").toEqual([]);
    expect.soft(sidecars(f.before),label+" before root").toEqual([]);
    if(result.status===0)expect(JSON.parse(readFileSync(join(f.root,label+".json"),"utf8")).status).toBe(status);
    if(label==="dry"){
      expect(f.hashes()).toEqual(original);
      expect(dbNames.map(name=>sha(join(f.before,name)))).toEqual(original);
      expect(readdirSync(f.data).sort()).toEqual([...dbNames].sort());
    }else{
      assertLegacyHashes(f,original);
      if(label==="apply")published=f.hashes();
      else expect.soft(f.hashes()).toEqual(published);
    }
  }
});
it.each(["between","after-publish"])("recovers checkpointed WAL inputs interrupted at %s without leaving sidecars",point=>{
  const f=fixture("wal-"+point,false,"both"),original=f.hashes();
  assertWalHeader(f,"both");
  expect(f.run("--apply","interrupted",["--interrupt-at",point]).status).toBe(75);
  expect(sidecars(f.data)).toEqual([]);
  assertLegacyHashes(f,original);
  const recovered=f.run("--apply","recovered");
  expect.soft(recovered.status,recovered.stderr).toBe(0);
  expect.soft(sidecars(f.data),"recovery").toEqual([]);
  assertLegacyHashes(f,original);
  const published=f.hashes();
  const verified=f.run("--verify","verified",["--before",f.before]);
  expect.soft(verified.status,verified.stderr).toBe(0);
  expect.soft(sidecars(f.data),"verify").toEqual([]);
  expect.soft(sidecars(f.before)).toEqual([]);
  assertLegacyHashes(f,original);
  const again=f.run("--apply","again");
  expect.soft(again.status,again.stderr).toBe(0);
  expect.soft(sidecars(f.data),"reapply").toEqual([]);
  assertLegacyHashes(f,original);
  expect(f.hashes()).toEqual(published);
});
it("refuses a nonempty WAL sidecar beside the published canvas.db without changing it",()=>{
  const f=fixture("published-sidecar"),original=f.hashes();
  expect(f.run("--apply","first").status).toBe(0);
  const published=f.hashes();
  // A real, nonempty SQLite WAL made on a private copy, as a crashed writer would leave it.
  const privateCopy=join(f.root,"wal-source.db");
  copyFileSync(join(f.data,"canvas.db"),privateCopy);
  const db=new DatabaseSync(privateCopy);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE doc_updates SET created_at=created_at+1;");
  const bytes=readFileSync(privateCopy+"-wal");
  db.close();
  expect(bytes.length).toBeGreaterThan(32);
  const wal=join(f.data,"canvas.db-wal");
  writeFileSync(wal,bytes);
  for(const mode of ["--verify","--apply"]){
    const result=f.run(mode,mode.slice(2));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("canvas.db has sidecars");
    expect(readFileSync(wal)).toEqual(bytes);
    assertLegacyHashes(f,original);
    expect(f.hashes()).toEqual(published);
  }
});
it("refuses a nonempty WAL sidecar beside a legacy backup without deleting it",()=>{
  const f=fixture("legacy-sidecar"),original=f.hashes();
  expect(f.run("--apply","first").status).toBe(0);
  const record=JSON.parse(readFileSync(join(f.data,".stash-canvas-migration.json"),"utf8"));
  // Produce an actual, nonempty SQLite WAL on a private copy, not on the retained backup.
  const privateCopy=join(f.root,"wal-source.db");
  copyFileSync(record.backups["canvas.db"],privateCopy);
  const db=new DatabaseSync(privateCopy);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE doc_updates SET created_at=created_at+1;");
  const bytes=readFileSync(privateCopy+"-wal");
  db.close();
  expect(bytes.length).toBeGreaterThan(32);
  const wal=record.backups["canvas.db"]+"-wal";
  writeFileSync(wal,bytes);
  const published=f.hashes();
  for(const mode of ["--verify","--apply"]){
    const result=f.run(mode,mode.slice(2));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unknown canvas migration artifacts");
    expect(result.stderr).toContain(wal.split("/").at(-1));
    expect(readFileSync(wal)).toEqual(bytes);
    assertLegacyHashes(f,original);
    expect(f.hashes()).toEqual(published);
  }
});
it("stops an orphan make without writing either input",()=>{
  const f=fixture("orphan",true),original=f.hashes();
  expect(f.run("--apply","orphan").status).not.toBe(0);
  expect(f.hashes()).toEqual(original);
  expect(JSON.parse(readFileSync(join(f.root,"orphan.json"),"utf8")).orphans).toHaveLength(1);
});
it.each(["before-swap","between","after-publish"])("recovers a verified publication interrupted at %s",point=>{
  const f=fixture(point);
  expect(f.run("--apply","interrupted",["--interrupt-at",point]).status).toBe(75);
  const result=f.run("--apply","recovered");
  expect(result.status,result.stderr).toBe(0);
  expect(f.run("--verify","verified").status).toBe(0);
  expect(f.run("--apply","again").status).toBe(0);
});


it("lists an orphan subdocument and leaves the pair untouched",()=>{
  const f=fixture("orphan-subdoc");
  const db=new DatabaseSync(join(f.data,"canvas.db"));
  db.prepare("DELETE FROM doc_updates WHERE name='project:c1'").run();db.close();
  const before=f.hashes();
  expect(f.run("--apply","orphan-subdoc").status).not.toBe(0);
  expect(f.hashes()).toEqual(before);
  expect(JSON.parse(readFileSync(join(f.root,"orphan-subdoc.json"),"utf8")).orphans[0].subdoc).toContain(":doc:");
});

it("refuses open handles on either candidate database",()=>{
  const f=fixture("open-holder"),before=f.hashes();
  for(const name of ["stash.db","canvas.db"]){
    const db=new DatabaseSync(join(f.data,name),{readOnly:true});
    try{
      const held=f.run("--apply","held-"+name);
      expect(held.status).not.toBe(0);
      expect(held.stderr).toContain("stash.db and canvas.db");
      expect(held.stderr).toContain(name);
    }
    finally{db.close();}
    expect(f.hashes()).toEqual(before);
  }
});

it("runtime reports a missing canvas marker and legacy update schema without listening",async()=>{
  const f=fixture("runtime");
  const {startSyncServer}=await import("../src/server");
  const {openIdentityStore}=await import("@stash/data");
  const old=new DatabaseSync(join(f.data,"stash.db"),{readOnly:true});
  try{await expect(startSyncServer({identity:{db:old},mode:"open",dbPath:join(f.data,"canvas.db"),port:5540})).rejects.toThrow(/unmigrated stash.db/);}
  finally{old.close();}
  const fresh=openIdentityStore(":memory:");
  try{await expect(startSyncServer({identity:fresh,mode:"open",dbPath:join(f.data,"canvas.db"),port:5540})).rejects.toThrow(/unmigrated canvas.db/);}
  finally{fresh.db.close();}
});

it("reports already migrated after ordinary writes, without comparing publication hashes",()=>{
  const f=fixture("live-writes");
  expect(f.run("--apply","first").status).toBe(0);
  const db=new DatabaseSync(join(f.data,"canvas.db"));
  db.prepare("UPDATE doc_updates SET created_at=created_at+1").run();db.close();
  const changed=f.hashes();
  const again=f.run("--apply","again");
  expect(again.status,again.stderr).toBe(0);
  expect(again.stdout).toContain("already migrated");
  expect(JSON.parse(again.stdout).status).toBe("already-applied");
  expect(f.hashes()).toEqual(changed);
  expect(f.run("--verify","verify").status).not.toBe(0);
});
it("re-applies after the published stash.db was written in WAL mode without leaving sidecars",()=>{
  const f=fixture("published-wal"),original=f.hashes();
  expect(f.run("--apply","first").status).toBe(0);
  const db=new DatabaseSync(join(f.data,"stash.db"));
  db.exec("PRAGMA journal_mode=WAL");
  db.prepare("UPDATE canvases SET title=? WHERE id=?").run("New title","c1");
  db.close();
  expect(readFileSync(join(f.data,"stash.db")).subarray(18,20).toString("hex")).toBe("0202");
  expect(sidecars(f.data)).toEqual([]);
  const changed=f.hashes();
  const result=f.run("--apply","again");
  expect(result.status,result.stderr).toBe(0);
  expect(result.stdout).toContain("already migrated");
  expect(sidecars(f.data)).toEqual([]);
  expect(f.hashes()).toEqual(changed);
  assertLegacyHashes(f,original);
});
it("reports exact manual restore paths when interrupted recovery cannot roll forward",()=>{
  const f=fixture("restore");
  expect(f.run("--apply","interrupted",["--interrupt-at","between"]).status).toBe(75);
  const record=JSON.parse(readFileSync(join(f.data,".stash-canvas-migration.json"),"utf8"));
  const db=new DatabaseSync(join(f.data,"canvas.db"));
  db.prepare("UPDATE doc_updates SET created_at=created_at+1").run();db.close();
  const changed=f.hashes();
  const result=f.run("--apply","refusal");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Manual restore");
  for(const name of ["stash.db","canvas.db"]){
    expect(result.stderr).toContain(record.backups[name]);
    expect(result.stderr).toContain(join(f.data,name));
  }
  expect(result.stderr).toContain(record.stage);
  expect(result.stderr).toContain(".stash-canvas-migration.json");
  expect(f.hashes()).toEqual(changed);
});
it("completed re-apply checks authority shape, not business-data hashes",()=>{
  const f=fixture("run-shape");
  expect(f.run("--apply","first").status).toBe(0);
  const db=new DatabaseSync(join(f.data,"stash.db"));
  db.exec("UPDATE canvases SET title='Fixture edit'");
  db.close();
  expect(f.run("--apply","after-edit").status).toBe(0);
  const old=new DatabaseSync(join(f.data,"stash.db"));
  old.exec("DROP TRIGGER agent_runs_end");old.close();
  const result=f.run("--apply","old-shape");
  expect(result.status).not.toBe(0);
  expect(result.stderr.includes("rebuild from frozen input")).toBe(true);
});

// Audit 2026-12-15 wave 3 (tools/workspaces/migrate.mjs).
it("a --dry-run after a publish interrupted at after-publish changes nothing and does not report applied",()=>{
  const f=fixture("dry-after-publish");
  expect(f.run("--apply","interrupted",["--interrupt-at","after-publish"]).status).toBe(75);
  const files=()=>readdirSync(f.data).sort();
  const before=files(),hashes=f.hashes();
  const dry=f.run("--dry-run","dry");
  expect(dry.status,dry.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(f.root,"dry.json"),"utf8")).status).toBe("dry-run");
  expect(files()).toEqual(before); // the staging directory and the open record are still there
  expect(f.hashes()).toEqual(hashes);
  const applied=f.run("--apply","recovered");
  expect(applied.status,applied.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(f.root,"recovered.json"),"utf8")).status).toBe("applied");
});
it("--verify refuses a receipt inside the --before snapshot and leaves the snapshot intact",()=>{
  const f=fixture("receipt-in-before");
  expect(f.run("--apply","apply").status).toBe(0);
  const target=join(f.before,"stash.db"),original=sha(target);
  const result=spawnSync(process.execPath,[resolve("../../tools/workspaces/migrate.mjs"),"--phase","canvas","--data",f.data,"--verify","--before",f.before,"--receipt",target],{encoding:"utf8",env:{...process.env,TMPDIR:join(f.root,"tmp")}});
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/receipt must be outside/);
  expect(sha(target)).toBe(original);
});
