import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi, afterEach } from "vitest";
import * as data from "../src/index";
import { WORKSPACE_SCHEMA, TABLES_PHASE_VERSION } from "../src/workspace-schema";
import { IDENTITY_SCHEMA } from "../src/auth-schema";

function fixture() {
  const base = resolve("../../.tmp");
  mkdirSync(base,{recursive:true});
  const dir = mkdtempSync(join(base,"media-phase-"));
  vi.stubEnv("STASH_DB",join(dir,"stash.db"));
  vi.stubEnv("STASH_STORE_MEDIA",join(dir,"store"));
  vi.stubEnv("STASH_CANVAS_DB",join(dir,"canvas.db"));
  return dir;
}
afterEach(()=>vi.unstubAllEnvs());

it("refuses tables-only database before writing and refuses legacy media on fresh bootstrap",()=>{
  const d=fixture();
  const path=join(d,"stash.db");
  const db=new DatabaseSync(path);
  db.exec(IDENTITY_SCHEMA+WORKSPACE_SCHEMA);
  db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(TABLES_PHASE_VERSION,"now","test","");
  db.close();
  expect(()=>data.openIdentityStore(path)).toThrow(/store|media/i);
  expect(existsSync(path+"-wal")).toBe(false);
  mkdirSync(join(d,"store","uploads"),{recursive:true});
  writeFileSync(join(d,"store","uploads","legacy.png"),"legacy");
  expect(()=>data.openIdentityStore(join(d,"fresh.db"))).toThrow(/store|media/i);
  expect(existsSync(join(d,"fresh.db"))).toBe(false);
});
it("marks a fresh database and requires the corresponding layout",()=>{
  const d=fixture();
  const db=data.openIdentityStore(join(d,"stash.db")).db;
  expect(db.prepare("SELECT version FROM schema_migrations").all()).toHaveLength(3);
  db.close();
  expect(existsSync(join(d,"store","workspaces","personal"))).toBe(true);
  rmSync(join(d,"store","workspaces"),{recursive:true});
  expect(()=>data.openIdentityStore(join(d,"stash.db"))).toThrow(/layout/);
  expect(()=>new data.Store({workspaceId:"personal",userId:"fixture"},join(d,"stash.db"))).toThrow(/layout/);
});
it("contains every workspace path including new leaves",()=>{
  const d=fixture();
  const fn=(data as unknown as {workspaceMediaPath(scope:{workspaceId:string},path:string):string}).workspaceMediaPath;
  expect(typeof fn).toBe("function");
  const a={workspaceId:"personal"}, b={workspaceId:"other"};
  expect(fn(a,"uploads/sample.png")).not.toBe(fn(b,"uploads/sample.png"));
  mkdirSync(join(d,"store","workspaces","personal"),{recursive:true});
  mkdirSync(join(d,"outside"));
  symlinkSync(join(d,"outside"),join(d,"store","workspaces","personal","bad"));
  expect(()=>fn(a,"bad/new.png")).toThrow();
  expect(()=>fn(a,"../outside.png")).toThrow();
  expect(()=>fn(a,"%2e%2e/outside.png")).toThrow();
  expect(()=>fn({workspaceId:"../other"},"a.png")).toThrow();
});
it("keeps recent and referenced uploads, isolates corrupt workspaces and removes failed insert files",()=>{
  const dir=fixture();
  const identity=data.getIdentityStore();
  const scope=data.ensurePersonalOwner(identity);
  identity.db.prepare("INSERT INTO workspaces VALUES (?,?,0)").run("other","Other");
  identity.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',0,0)").run("other",scope.userId);
  const a=data.getStore(scope), b=data.getStore({...scope,workspaceId:"other"});
  const png=Uint8Array.from([137,80,78,71,0,0,0,0,73,69,78,68,174,66,96,130]);
  const save=(data.saveUpload as unknown as (bytes:Uint8Array,store:data.Store)=>ReturnType<typeof data.saveUpload>);
  const ids=vi.spyOn(crypto,"randomUUID").mockReturnValue("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const expired=save(png,a), recent=save(png,b);
  ids.mockRestore();
  expect(expired.path).toBe(recent.path);
  expect(existsSync(join(dir,"store","workspaces","personal",expired.path))).toBe(true);
  const db=identity.db;
  db.prepare("UPDATE uploads SET created_at='2000-01-01' WHERE workspace_id='personal'").run();
  db.prepare("INSERT INTO items VALUES (?,?,?,?,?,?,?)").run("personal",scope.userId,"bad","image","{","now","now");
  const sweep=(data as unknown as {sweepWorkspaceUploads(identity:data.IdentityStore,now:number):unknown}).sweepWorkspaceUploads;
  expect(typeof sweep).toBe("function");
  sweep(identity,Date.now());
  expect(existsSync(join(dir,"store","workspaces","personal",expired.path))).toBe(true);
  expect(existsSync(join(dir,"store","workspaces","other",recent.path))).toBe(true);
  db.prepare("DELETE FROM items WHERE id='bad'").run();
  sweep(identity,Date.now());
  expect(existsSync(join(dir,"store","workspaces","personal",expired.path))).toBe(false);
  expect(existsSync(join(dir,"store","workspaces","other",recent.path))).toBe(true);
  expect(db.prepare("SELECT count(*) n FROM uploads WHERE workspace_id='personal'").get()?.n).toBe(0);
  db.exec("CREATE TRIGGER reject_upload BEFORE INSERT ON uploads BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  expect(()=>save(png,a)).toThrow();
  expect(db.prepare("SELECT count(*) n FROM uploads WHERE workspace_id='personal'").get()?.n).toBe(0);
  expect(readdirSync(join(dir,"store","workspaces","personal","uploads"))).toEqual([]);
});
it("refuses a database paired with a different initialized store",()=>{
  const a=fixture(), da=data.openIdentityStore(join(a,"stash.db")).db;
  da.close();
  const b=fixture(), db=data.openIdentityStore(join(b,"stash.db")).db;
  db.close();
  expect(()=>data.openIdentityStore(join(a,"stash.db"))).toThrow(/layout/);
});
it("does not sweep uploads in an unknown workspace layout",()=>{
  const dir=fixture(), identity=data.getIdentityStore(), scope=data.ensurePersonalOwner(identity), store=data.getStore(scope);
  const png=Uint8Array.from([137,80,78,71,0,0,0,0,73,69,78,68,174,66,96,130]);
  const upload=data.saveUpload(png,store);
  identity.db.prepare("UPDATE uploads SET created_at='2000-01-01'").run();
  mkdirSync(join(dir,"store","workspaces","personal","unknown"));
  data.sweepWorkspaceUploads(identity);
  expect(data.uploadExists(upload.path,store)).toBe(true);
});

it("sweeps an aged collision referenced only in the other workspace",()=>{
  const dir=fixture(), identity=data.getIdentityStore(), scope=data.ensurePersonalOwner(identity);
  const db=identity.db;
  db.prepare("INSERT INTO workspaces VALUES (?,?,0)").run("other","Other");
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',0,0)").run("other",scope.userId);
  const a=data.getStore(scope), b=data.getStore({...scope,workspaceId:"other"});
  const png=Uint8Array.from([137,80,78,71,0,0,0,0,73,69,78,68,174,66,96,130]);
  const ids=vi.spyOn(crypto,"randomUUID").mockReturnValue("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  let refA:ReturnType<typeof data.saveUpload>, refB:ReturnType<typeof data.saveUpload>;
  try {refA=data.saveUpload(png,a);refB=data.saveUpload(png,b);}
  finally {ids.mockRestore();}
  expect(refA.path).toBe(refB.path);
  a.putItem(data.buildUserItem({kind:"image",title:"Referenced in personal",payload:{media:{root:"store",path:refA.path},width:1,height:1}}));
  db.prepare("UPDATE uploads SET created_at='2000-01-01'").run();
  expect(data.sweepWorkspaceUploads(identity)).toEqual(["other/"+refB.path]);
  expect(data.uploadExists(refA.path,a)).toBe(true);
  expect(data.uploadExists(refB.path,b)).toBe(false);
  expect(existsSync(join(dir,"store","workspaces","personal",refA.path))).toBe(true);
  expect(existsSync(join(dir,"store","workspaces","other",refB.path))).toBe(false);
  expect(db.prepare("SELECT workspace_id FROM uploads WHERE path=?").all(refA.path)).toEqual([{workspace_id:"personal"}]);
});

it("fresh stash bootstrap refuses a legacy canvas before producing a marker or media layout",()=>{
  const d=fixture();
  const canvas=join(d,"canvas.db");
  const legacy=new DatabaseSync(canvas);
  legacy.exec("CREATE TABLE doc_updates(seq INTEGER PRIMARY KEY,name TEXT,data BLOB,created_at INTEGER)");
  legacy.close();
  expect(()=>data.openIdentityStore(join(d,"stash.db"))).toThrow(/existing canvas.db/);
  expect(existsSync(join(d,"stash.db"))).toBe(false);
  expect(existsSync(join(d,"store","workspaces"))).toBe(false);
});
