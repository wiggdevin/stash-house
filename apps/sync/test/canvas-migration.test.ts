import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync,mkdtempSync,readFileSync,copyFileSync } from "node:fs";
import { dirname,join,resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect,it } from "vitest";
import * as Y from "yjs";
import { IDENTITY_SCHEMA } from "../../../packages/data/src/auth-schema";
import { WORKSPACE_SCHEMA,TABLES_PHASE_VERSION,STORE_PHASE_VERSION } from "../../../packages/data/src/workspace-schema";
import { ensurePersonalOwnerRow } from "../../../packages/data/src/personal-owner";

const sha=(file:string)=>createHash("sha256").update(readFileSync(file)).digest("hex");
function fixture(wave:string,orphan=false){
  const root=mkdtempSync(join(dirname(process.env.STASH_DB!),"canvas-phase-"+wave+"-"));
  const data=join(root,"data"),before=join(root,"before"),tmp=join(root,"tmp");
  for(const dir of [data,before,tmp])mkdirSync(dir,{recursive:true});
  const stash=new DatabaseSync(join(data,"stash.db"));
  stash.exec(IDENTITY_SCHEMA+WORKSPACE_SCHEMA);
  const owner=ensurePersonalOwnerRow(stash,1);
  for(const version of [TABLES_PHASE_VERSION,STORE_PHASE_VERSION])stash.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(version,"old","old-digest","owner@example.test");
  stash.prepare(`INSERT INTO makes(workspace_id,created_by,id,canvas_id,frame_id,make_type,title,json,created_at,updated_at)
    VALUES ('personal',?,'make',?,'frame','site','Title','{}','old','old')`).run(owner,orphan?"missing":"c1");
  stash.prepare("INSERT INTO make_versions VALUES ('personal',?,'make',1,'fixture','{}','old')").run(owner);
  stash.prepare("INSERT INTO render_jobs(workspace_id,requester_id,id,make_id,status,progress,created_at,updated_at) VALUES ('personal',?,'render','make','done',1,'old','old')").run(owner);
  stash.close();
  const canvas=new DatabaseSync(join(data,"canvas.db"));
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
},15000);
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
},15000);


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
