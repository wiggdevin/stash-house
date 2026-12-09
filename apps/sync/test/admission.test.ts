/** Direct, side-effect-free tests of the exact onAuthenticate decision; no server listens in this suite. */
import { createHash } from "node:crypto";
import { afterEach,expect,it } from "vitest";
import { mintSyncGrant,openIdentityStore,Store } from "@stash/data";
import { admitCanvas } from "../src/server";

const origin="https://fixture.example.test",host=new URL(origin).host;
const root="workspace:W1:project:one";
const cleanups:(()=>void)[]=[];
afterEach(()=>{while(cleanups.length)cleanups.pop()!();});

function fixture(){
  const identity=openIdentityStore(":memory:"),db=identity.db,now=Date.now();
  cleanups.push(()=>db.close());
  db.prepare("INSERT INTO users(id,created_at) VALUES ('A',?)").run(now);
  db.prepare("INSERT INTO sessions VALUES ('s','A','fixture@example.test','fixture-session-hash',?,?,?,NULL)").run(now,now,now+600000);
  for(const w of ["W1","W2"]){
    db.prepare("INSERT INTO workspaces VALUES (?,?,?)").run(w,w,now);
    db.prepare("INSERT INTO workspace_members VALUES (?,'A','owner','active',?,?)").run(w,now,now);
    const store=new Store({workspaceId:w,userId:"A"},db);
    store.registerCanvas("one","One");store.registerCanvas("two","Two");
  }
  const actor={workspaceId:"W1",userId:"A",canvasId:"one",sessionId:"s",purpose:"browser" as const,jobId:null};
  const token=mintSyncGrant(identity,actor,"google")!.token;
  const invoke=(t=token,name=root,headers:Record<string,string>={host,origin})=>
    admitCanvas(identity,"google",origin,[],5541,name,t,new Headers(headers));
  return {db,identity,actor,token,invoke};
}
it("valid registered browser authority is admitted",()=>{
  const f=fixture();expect(f.invoke().identity.name).toBe(root);
});
it.each(["empty","malformed","unknown"] as const)("denies %s grant",kind=>{
  const f=fixture();
  const token=kind==="empty"?"":kind==="malformed"?"bad":"z".repeat(43);
  expect(()=>f.invoke(token)).toThrow(/authority refused/);
});
it("denies expired grant",()=>{
  const f=fixture(),token=mintSyncGrant(f.identity,f.actor,"google",Date.now()-301000)!.token;
  expect(()=>f.invoke(token)).toThrow(/authority refused/);
});
it("denies revoked grant",()=>{
  const f=fixture(),token=mintSyncGrant(f.identity,f.actor,"google")!.token;
  f.db.prepare("UPDATE sync_grants SET revoked_at=1 WHERE token_hash=?").run(createHash("sha256").update(token).digest("hex"));
  expect(()=>f.invoke(token)).toThrow(/authority refused/);
});
it("denies wrong workspace",()=>{const f=fixture();expect(()=>f.invoke(f.token,"workspace:W2:project:one")).toThrow(/authority refused/);});
it("denies wrong canvas",()=>{const f=fixture();expect(()=>f.invoke(f.token,"workspace:W1:project:two")).toThrow(/authority refused/);});
it("denies unregistered subdoc",()=>{const f=fixture();expect(()=>f.invoke(f.token,root+":doc:abcdefgh")).toThrow(/authority refused/);});
it("denies missing registry root",()=>{const f=fixture();expect(()=>f.invoke(f.token,"workspace:W1:project:missing")).toThrow(/authority refused/);});
it("denies deleted canvas",()=>{const f=fixture();f.db.prepare("UPDATE canvases SET deleted_at='now' WHERE workspace_id='W1' AND id='one'").run();expect(()=>f.invoke()).toThrow(/authority refused/);});
it("denies legacy name",()=>{const f=fixture();expect(()=>f.invoke(f.token,"project:one")).toThrow(/authority refused/);});
it.each(["host","origin","missing-origin"] as const)("denies wrong %s",kind=>{
  const f=fixture();
  const headers:Record<string,string>=kind==="host"?{host:"wrong.example.test",origin}:kind==="origin"?{host,origin:"https://wrong.example.test"}:{host};
  expect(()=>f.invoke(f.token,root,headers)).toThrow(/authority refused/);
});
it("denies idle-expired session without relying on the revoke trigger",()=>{
  const f=fixture();f.db.prepare("UPDATE sessions SET last_seen_at=0 WHERE id='s'").run();
  expect(()=>f.invoke()).toThrow(/authority refused/);
});
it("denies absolute-expired session without relying on the revoke trigger",()=>{
  const f=fixture();f.db.prepare("UPDATE sessions SET expires_at=0 WHERE id='s'").run();
  expect(()=>f.invoke()).toThrow(/authority refused/);
});
it("denies revoked session even if the grant row was already revoked atomically",()=>{
  const f=fixture();f.db.prepare("UPDATE sessions SET revoked_at=1 WHERE id='s'").run();
  expect(()=>f.invoke()).toThrow(/authority refused/);
});
