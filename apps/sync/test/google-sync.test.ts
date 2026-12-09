import { mkdtempSync } from "node:fs";
import { dirname,join } from "node:path";
import { createHash,randomBytes } from "node:crypto";
import { afterEach,expect,it,vi } from "vitest";
import { HocuspocusProvider,HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import { createDecoder,readVarString,readVarUint } from "lib0/decoding";
import * as Y from "yjs";
import { openIdentityStore,mintSyncGrant,Store,checkSyncGrant,signInGoogle,readAuthSession,startAgentRun,endAgentRun,endAbandonedAgentRuns } from "@stash/data";
import { canvasDocName,createCanvasDoc,ops } from "@stash/doc";
import { loadDocState } from "../src/store";
import { startTestSync } from "./fixture";

// Port acquisition is bounded separately; the per-state wait remains 4s.
vi.setConfig({testTimeout:40000});
const origin="https://stash.example.test",host=new URL(origin).host;
const cleanups:(()=>unknown)[]=[];
afterEach(async()=>{while(cleanups.length)await cleanups.pop()!();});
async function until(ok:()=>boolean,ms=4000){
  const start=Date.now();while(!ok()){if(Date.now()-start>ms)throw new Error("condition did not settle");await new Promise(r=>setTimeout(r,20));}
}

async function fixture(){
  const identity=openIdentityStore(":memory:"),db=identity.db,now=Date.now();
  cleanups.push(()=>db.close());
  for(const user of ["A","B"]){
    db.prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(user,now);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,NULL)").run("session-"+user,user,user+"@example.test",createHash("sha256").update(randomBytes(32)).digest("hex"),now,now,now+600_000);
  }
  for(const w of ["W1","W2"]){
    db.prepare("INSERT INTO workspaces VALUES (?,?,?)").run(w,w,now);
    db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?,?)").run(w,"B",now,now);
  }
  db.prepare("INSERT INTO workspace_members VALUES ('W1','A','member','active',?,?)").run(now,now);
  for(const w of ["W1","W2"]){const store=new Store({workspaceId:w,userId:"B"},db);for(const canvas of ["same","other","deleted"])store.registerCanvas(canvas,canvas);}
  db.prepare("INSERT INTO canvas_subdocs VALUES ('W1','other','abcdefgh')").run();
  const grant=(user:string,w:string,canvasId:string,at=Date.now())=>mintSyncGrant(identity,{workspaceId:w,userId:user,canvasId,sessionId:"session-"+user,purpose:"browser",jobId:null},"google",at);
  const dir=mkdtempSync(join(dirname(process.env.STASH_CANVAS_DB!),"google-sync-"));
  const path=join(dir,"canvas.db");
  const server=await startTestSync({identity,mode:"google",canonicalOrigin:origin,dbPath:path,resolveItem:(id,scope)=>id==="private-one"&&scope.workspaceId==="W1"?{id,kind:"image"}:new Store(scope,db).getItem(id)});
  cleanups.push(()=>server.stop());
  return {identity,db,server,path,grant};
}
function transport(port:number,frames:{name:string;kind:number}[],headers:Record<string,string>={host,origin}){
  class ObservedSocket extends WebSocket{
    constructor(url:string,protocols?:string|string[]){
      super(url,protocols,{headers});
      this.on("message",data=>{
        try{const d=createDecoder(new Uint8Array(data as Buffer));frames.push({name:readVarString(d).split("\0")[0]!,kind:readVarUint(d)});}catch{/* transport control */}
      });
    }
  }
  const ws=new HocuspocusProviderWebsocket({url:`ws://127.0.0.1:${port}`,WebSocketPolyfill:ObservedSocket});
  cleanups.push(()=>ws.destroy());return ws;
}
function peer(ws:HocuspocusProviderWebsocket,name:string,token:string){
  const doc=createCanvasDoc();let denied=false;
  const provider=new HocuspocusProvider({websocketProvider:ws,document:doc,name,token,onAuthenticationFailed:()=>{denied=true;}});
  provider.attach();cleanups.push(()=>{provider.destroy();doc.destroy();});
  return {doc,provider,denied:()=>denied};
}
const count=(db:import("node:sqlite").DatabaseSync)=>db.prepare("SELECT COUNT(*) AS n FROM doc_updates").get()?.n;
const documentFrames=(frames:{kind:number}[])=>frames.filter(f=>[0,1,4].includes(f.kind)).length;
const name=(w:string,c:string)=>canvasDocName(w,c);
const cases=["empty","malformed","expired","revoked","workspace","canvas","session","missing","deleted","legacy","subdoc","host","origin","missing-origin"] as const;

it.each(cases)("denies %s without document/awareness frames or a persisted row",async(kind)=>{
  const f=await fixture(),frames:{name:string;kind:number}[]=[];
  let n=name("W1","same"),token=f.grant("A","W1","same")!.token,headers:Record<string,string>={host,origin};
  switch(kind){
    case "empty":token="";break;
    case "malformed":token="short";break;
    case "expired":token=f.grant("A","W1","same",Date.now()-301_000)!.token;break;
    case "revoked":f.db.prepare("UPDATE sync_grants SET revoked_at=1").run();break;
    case "workspace":n=name("W2","same");break;
    case "canvas":n=name("W1","other");break;
    case "session":f.db.prepare("UPDATE sessions SET revoked_at=1 WHERE id='session-A'").run();break;
    case "missing":n=name("W1","missing");expect(f.grant("A","W1","missing")).toBeNull();break;
    case "deleted":token=f.grant("A","W1","deleted")!.token;n=name("W1","deleted");f.db.prepare("UPDATE canvases SET deleted_at='now' WHERE workspace_id='W1' AND id='deleted'").run();break;
    case "legacy":n="project:same";break;
    case "subdoc":n=name("W1","same")+":doc:abcdefgh";break;
    case "host":headers={host:"foreign.example.test",origin};break;
    case "origin":headers={host,origin:"https://foreign.example.test"};break;
    case "missing-origin":headers={host};break;
  }
  const p=peer(transport(f.server.port,frames,headers),n,token);
  await until(p.denied);
  expect(p.provider.isSynced).toBe(false);
  expect(documentFrames(frames)).toBe(0);
  expect(count(f.server.db)).toBe(0);
});

it("presence is invisible to a transport that never authenticates; two logical docs admit independently",async()=>{
  const f=await fixture(),frames:{name:string;kind:number}[]=[];
  const ws=transport(f.server.port,frames);
  const a=peer(ws,name("W1","same"),f.grant("A","W1","same")!.token);
  await until(()=>a.provider.isSynced);
  a.provider.setAwarenessField("user",{name:"A"});
  await until(()=>f.server.hocuspocus.documents.get(name("W1","same"))!.awareness.getStates().size>0);
  const raw=new globalThis.WebSocket(`ws://127.0.0.1:${f.server.port}`);
  cleanups.push(()=>raw.close());let messages=0;raw.addEventListener("message",()=>{messages++;});
  await until(()=>raw.readyState===globalThis.WebSocket.OPEN);
  a.provider.setAwarenessField("user",{name:"A changed"});
  const denied=peer(ws,name("W2","same"),f.grant("A","W1","same")!.token);
  await until(denied.denied);
  expect(documentFrames(frames.filter(f=>f.name===name("W2","same")))).toBe(0);
  await new Promise(r=>setTimeout(r,150));
  expect(messages).toBe(0);
  expect(a.provider.isSynced).toBe(true);
  expect(f.server.db.prepare("SELECT 1 FROM doc_updates WHERE workspace_id='W2'").get()).toBeUndefined();
});

it("separates same-id workspaces, checks references, and closes only the removed member",async()=>{
  const f=await fixture();
  const a=peer(transport(f.server.port,[]),name("W1","same"),f.grant("A","W1","same")!.token);
  const b=peer(transport(f.server.port,[]),name("W1","same"),f.grant("B","W1","same")!.token);
  const other=peer(transport(f.server.port,[]),name("W2","same"),f.grant("B","W2","same")!.token);
  await until(()=>a.provider.isSynced&&b.provider.isSynced&&other.provider.isSynced);
  a.doc.getMap("meta").set("A-only","first");
  await until(()=>b.doc.getMap("meta").get("A-only")==="first"&&!a.provider.hasUnsyncedChanges);
  expect(other.doc.getMap("meta").get("A-only")).toBeUndefined();
  ops.placeItem(a.doc,{itemId:"private-one",itemKind:"image",x:0,y:0},"local-user");
  await until(()=>ops.listItemNodes(b.doc).length===1);
  ops.placeItem(other.doc,{itemId:"private-one",itemKind:"image",x:0,y:0},"local-user");
  await until(()=>!f.server.hocuspocus.documents.get(name("W2","same"))?.getConnectionsCount());
  const revoking=Date.now();
  // The update is enqueued, then the membership transaction ends the grant before the next event-loop turn.
  a.doc.getMap("meta").set("while-revoking","not admitted");
  f.db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE workspace_id='W1' AND user_id='A'").run(revoking);
  await until(()=>f.server.hocuspocus.documents.get(name("W1","same"))!.getConnectionsCount()===1,5000);
  const closed=Date.now();
  a.doc.getMap("meta").set("after-close","not admitted");
  b.doc.getMap("meta").set("B-survives","yes");
  await until(()=>!b.provider.hasUnsyncedChanges);
  expect(b.doc.getMap("meta").get("while-revoking")).toBeUndefined();
  expect(b.doc.getMap("meta").get("after-close")).toBeUndefined();
  expect(closed-revoking).toBeLessThan(5000);
  const persisted=new Y.Doc();Y.applyUpdate(persisted,loadDocState(f.server.db,name("W1","same"))!);
  expect(persisted.getMap("meta").get("B-survives")).toBe("yes");
  expect(persisted.getMap("meta").get("after-close")).toBeUndefined();
  expect(persisted.getMap("meta").get("while-revoking")).toBeUndefined();
  persisted.destroy();
  console.log("isolated Google sync: scoped edit persisted; foreign item refused; membership close elapsed ms",closed-revoking);
});

it("admits an actual internal job peer on loopback only while its stored job runs",async()=>{
  const f=await fixture();
  f.db.prepare("INSERT INTO generation_jobs VALUES ('W1','A','job','in_progress','item','same','{}','now','now')").run();
  const grant=mintSyncGrant(f.identity,{workspaceId:"W1",userId:"A",sessionId:null,canvasId:"same",purpose:"job",jobId:"job"},"google")!;
  const doc=createCanvasDoc();
  const provider=new HocuspocusProvider({url:`ws://127.0.0.1:${f.server.port}`,name:name("W1","same"),token:grant.token,document:doc});
  cleanups.push(()=>{provider.destroy();doc.destroy();});
  await until(()=>provider.isSynced);
  doc.getMap("meta").set("job","working");
  await until(()=>!provider.hasUnsyncedChanges);
  f.db.prepare("UPDATE generation_jobs SET status='success' WHERE id='job'").run();
  await until(()=>!f.server.hocuspocus.documents.get(name("W1","same"))?.getConnectionsCount(),5000);
});

it("direct subdocument copy requires checked source and target and never replaces a registered body",async()=>{
  const f=await fixture();
  const {withDoc}=await import("../src/server");
  const {copySubdocs}=await import("../src/subdoc");
  const token=f.grant("A","W1","other")!.token;
  const checked=checkSyncGrant(f.identity,token,"google")!;
  const source=name("W1","other")+":doc:abcdefgh";
  await withDoc(f.server.hocuspocus,source,checked,d=>d.getText("body").insert(0,"copy me"));
  expect(await copySubdocs(f.server.hocuspocus,checked,[{from:"abcdefgh",to:"ijklmnop"}])).toEqual({copied:1});
  const target=name("W1","other")+":doc:ijklmnop";
  expect(await withDoc(f.server.hocuspocus,target,checked,d=>d.getText("body").toString())).toBe("copy me");
  await expect(copySubdocs(f.server.hocuspocus,checked,[{from:"abcdefgh",to:"ijklmnop"}])).rejects.toThrow(/already exists/);
  await expect(withDoc(f.server.hocuspocus,name("W2","other"),checked,()=>null)).rejects.toThrow(/authority/);
});

it("drains an already admitted update before closing that logical editor while another remains",async()=>{
  const f=await fixture();
  const a=peer(transport(f.server.port,[]),name("W1","same"),f.grant("A","W1","same")!.token);
  const b=peer(transport(f.server.port,[]),name("W1","same"),f.grant("B","W1","same")!.token);
  await until(()=>a.provider.isSynced&&b.provider.isSynced);
  let admitted=false,release!:()=>void;
  const pause=new Promise<void>(resolve=>{release=resolve;});
  let hold=true;
  f.server.hocuspocus.configuration.extensions.push({
    async beforeSync({context,type}:any){
      if(hold&&type===2&&context.grant.userId==="A"){hold=false;admitted=true;await pause;}
    }
  });
  try{
    a.doc.getMap("meta").set("admitted-before-revoke","yes");
    await until(()=>admitted);
    const began=Date.now();
    f.db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE workspace_id='W1' AND user_id='A'").run(began);
    // Cross the sweep interval while the accepted update is still inside the document gate.
    await new Promise(r=>setTimeout(r,1250));
    expect(f.server.hocuspocus.documents.get(name("W1","same"))!.getConnectionsCount()).toBe(2);
    release();
    await until(()=>f.server.hocuspocus.documents.get(name("W1","same"))!.getConnectionsCount()===1);
    expect(Date.now()-began).toBeLessThan(5000);
    await until(()=>b.doc.getMap("meta").get("admitted-before-revoke")==="yes");
    a.doc.getMap("meta").set("after-revoke","no");
    b.doc.getMap("meta").set("survivor","yes");
    await until(()=>!b.provider.hasUnsyncedChanges);
    expect(b.doc.getMap("meta").get("after-revoke")).toBeUndefined();
    a.provider.destroy();b.provider.destroy();await f.server.stop();
    const {openCanvasDb}=await import("../src/store");
    const reopened=openCanvasDb(f.path),doc=createCanvasDoc();
    try{Y.applyUpdate(doc,loadDocState(reopened,name("W1","same"))!);
      expect(doc.getMap("meta").get("admitted-before-revoke")).toBe("yes");
      expect(doc.getMap("meta").get("survivor")).toBe("yes");
      expect(doc.getMap("meta").get("after-revoke")).toBeUndefined();
    }finally{doc.destroy();reopened.close();}
  }finally{release();}
},40000);

it.each(["own","other","browser","terminal"] as const)("job placeholder reference: %s",async kind=>{
  const f=await fixture();
  const jobId="g_"+"7".repeat(32),itemId="u_"+"8".repeat(32);
  const {AgentStore}=await import("@stash/data");
  const time=new Date().toISOString();
  new AgentStore(new Store({workspaceId:"W1",userId:"A"},f.db)).putJob({
    id:jobId,status:"in_progress",mode:"generate",provider:"mock",model:"fixture",prompt:"synthetic",
    sources:[],credits:0,itemId,canvasId:"same",nodeId:null,requestedBy:"user",errorCode:null,createdAt:time,updatedAt:time,
  });
  const browser=kind==="browser";
  const grant=browser?f.grant("A","W1","same")!:mintSyncGrant(f.identity,{workspaceId:"W1",userId:"A",sessionId:null,canvasId:"same",purpose:"job",jobId},"google")!;
  const doc=createCanvasDoc();
  const provider=new HocuspocusProvider({url:`ws://127.0.0.1:${f.server.port}`,name:name("W1","same"),token:grant.token,document:doc,...(browser?{websocketProvider:transport(f.server.port,[])}:{})});
  if(browser) provider.attach();
  cleanups.push(()=>{provider.destroy();doc.destroy();});
  await until(()=>provider.isSynced);
  if(kind==="terminal") f.db.prepare("UPDATE generation_jobs SET status='failure' WHERE id=?").run(jobId);
  const {placeGenerationPlaceholder}=await import("@stash/doc");
  const id=placeGenerationPlaceholder(doc,{itemId:kind==="other"?"u_"+"9".repeat(32):itemId,jobId,name:"Fixture",width:100,height:100,x:0,y:0},"server");
  const live=()=>f.server.hocuspocus.documents.get(name("W1","same"));
  if(kind==="own"){
    await until(()=>!provider.hasUnsyncedChanges&&live()?.getMap("artboards").has(id)===true);
    expect(ops.listItemNodes(live() as unknown as Y.Doc).find(n=>n.id===id)?.itemId).toBe(itemId);
  }else{
    await until(()=>!live()?.getConnectionsCount(),5000);
    expect(live()?.getMap("artboards").has(id)??false).toBe(false);
  }
  const saved=createCanvasDoc();
  try{
    Y.applyUpdate(saved,loadDocState(f.server.db,name("W1","same"))!);
    expect(saved.getMap("artboards").has(id)).toBe(kind==="own");
  }finally{saved.destroy();}
});

type GoogleFixture=Awaited<ReturnType<typeof fixture>>;
function canvasState(f:GoogleFixture){return f.server.hocuspocus.documents.get(name("W1","same"))! as unknown as Y.Doc;}
function itemNode(f:GoogleFixture,id:string){return ops.listItemNodes(canvasState(f)).find(n=>n.id===id);}
function browserEditor(f:GoogleFixture,user="A"){return peer(transport(f.server.port,[]),name("W1","same"),f.grant(user,"W1","same")!.token);}
async function seedPendingPlaceholder(f:GoogleFixture){
  const {AgentStore}=await import("@stash/data");
  const {placeGenerationPlaceholder}=await import("@stash/doc");
  const scope={workspaceId:"W1",userId:"A"},time=new Date().toISOString();
  const job:import("@stash/schema").GenJob={
    id:"g_"+"a".repeat(32),status:"in_progress",mode:"generate",provider:"mock",model:"fixture",prompt:"synthetic",
    sources:[],credits:0,itemId:"u_"+"b".repeat(32),canvasId:"same",nodeId:null,requestedBy:"user",errorCode:null,createdAt:time,updatedAt:time,
  };
  const jobs=new AgentStore(new Store(scope,f.db));
  jobs.putJob(job);
  const grant=mintSyncGrant(f.identity,{...scope,sessionId:null,canvasId:"same",purpose:"job",jobId:job.id},"google")!;
  const doc=createCanvasDoc(),provider=new HocuspocusProvider({url:`ws://127.0.0.1:${f.server.port}`,name:name("W1","same"),token:grant.token,document:doc});
  cleanups.push(()=>{provider.destroy();doc.destroy();});
  await until(()=>provider.isSynced);
  const id=placeGenerationPlaceholder(doc,{itemId:job.itemId,jobId:job.id,name:"Pending",width:100,height:100,x:0,y:0},"server");
  await until(()=>!provider.hasUnsyncedChanges&&!!itemNode(f,id));
  return {job,jobs,scope,id,doc,provider};
}

it("a member browser edits ordinary nodes and moves, resizes and deletes an in-flight placeholder",async()=>{
  const f=await fixture(),pending=await seedPendingPlaceholder(f),member=browserEditor(f);
  await until(()=>member.provider.isSynced&&member.doc.getMap("artboards").has(pending.id));
  const ordinary=ops.placeItem(member.doc,{itemId:"private-one",itemKind:"image",x:400,y:100},"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&!!itemNode(f,ordinary));
  const oldOrdinary=itemNode(f,ordinary)!;
  ops.moveNodes(member.doc,[ordinary],20,30,"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&itemNode(f,ordinary)?.left===oldOrdinary.left+20);
  const prior=itemNode(f,pending.id)!;
  ops.moveNodes(member.doc,[pending.id],10,15,"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&itemNode(f,pending.id)?.left===prior.left+10);
  ops.resizeNode(member.doc,pending.id,160,180,"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&itemNode(f,pending.id)?.width===160&&itemNode(f,pending.id)?.height===180);
  expect(itemNode(f,pending.id)?.itemId).toBe(pending.job.itemId);
  ops.deleteNodes(member.doc,[pending.id],"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&!itemNode(f,pending.id)&&!pending.doc.getMap("artboards").has(pending.id));
  expect(itemNode(f,ordinary)?.itemId).toBe("private-one");
  expect(member.provider.isSynced).toBe(true);
  const saved=createCanvasDoc();
  try{Y.applyUpdate(saved,loadDocState(f.server.db,name("W1","same"))!);
    expect(saved.getMap("artboards").has(pending.id)).toBe(false);
    expect(saved.getMap("artboards").has(ordinary)).toBe(true);
  }finally{saved.destroy();}
});

it.each(["add","repoint"] as const)("a browser cannot %s a reference to the in-flight placeholder's missing item",async kind=>{
  const f=await fixture(),pending=await seedPendingPlaceholder(f),member=browserEditor(f);
  await until(()=>member.provider.isSynced&&member.doc.getMap("artboards").has(pending.id));
  const ordinary=ops.placeItem(member.doc,{itemId:"private-one",itemKind:"image",x:400,y:100},"local-user");
  await until(()=>!member.provider.hasUnsyncedChanges&&!!itemNode(f,ordinary));
  let changed=ordinary;
  if(kind==="add") changed=ops.placeItem(member.doc,{itemId:pending.job.itemId,itemKind:"image",x:500,y:100},"local-user");
  else (member.doc.getMap("artboards").get(ordinary) as Y.Map<unknown>).set("itemId",pending.job.itemId);
  await until(()=>f.server.hocuspocus.documents.get(name("W1","same"))!.getConnectionsCount()===1);
  expect(itemNode(f,pending.id)?.itemId).toBe(pending.job.itemId);
  expect(itemNode(f,ordinary)?.itemId).toBe("private-one");
  if(kind==="add")expect(itemNode(f,changed)).toBeUndefined();
  const saved=createCanvasDoc();
  try{Y.applyUpdate(saved,loadDocState(f.server.db,name("W1","same"))!);
    expect(ops.listItemNodes(saved).filter(n=>n.itemId===pending.job.itemId).map(n=>n.id)).toEqual([pending.id]);
  }finally{saved.destroy();}
});

it("after a stored job succeeds, both member and owner browser peers pass ordinary reference checks",async()=>{
  const f=await fixture(),pending=await seedPendingPlaceholder(f);
  const a=browserEditor(f,"A"),b=browserEditor(f,"B");
  await until(()=>a.provider.isSynced&&b.provider.isSynced&&a.doc.getMap("artboards").has(pending.id)&&b.doc.getMap("artboards").has(pending.id));
  const {buildUserItem}=await import("@stash/data");
  const {completeGeneration}=await import("@stash/doc");
  const cover="https://fixture.invalid/generated.png";
  new Store(pending.scope,f.db).putItem(buildUserItem({kind:"image",title:"Finished",payload:{media:{root:"remote",url:cover},width:100,height:100}},{id:pending.job.itemId}));
  pending.jobs.putJob({...pending.job,status:"success",updatedAt:new Date().toISOString()});
  completeGeneration(a.doc,pending.job.id,{title:"Finished",cover,width:100,height:100},"server");
  await until(()=>!a.provider.hasUnsyncedChanges&&itemNode(f,pending.id)?.cache.cover===cover);
  expect(itemNode(f,pending.id)?.genJobId).toBeUndefined();
  const first=ops.placeItem(a.doc,{itemId:pending.job.itemId,itemKind:"image",x:300,y:100},"local-user");
  const second=ops.placeItem(b.doc,{itemId:pending.job.itemId,itemKind:"image",x:600,y:100},"local-user");
  await until(()=>!a.provider.hasUnsyncedChanges&&!b.provider.hasUnsyncedChanges&&!!itemNode(f,first)&&!!itemNode(f,second));
  expect(a.provider.isSynced&&b.provider.isSynced).toBe(true);
  expect(itemNode(f,first)?.itemId).toBe(pending.job.itemId);
  expect(itemNode(f,second)?.itemId).toBe(pending.job.itemId);
});

it.each(["end","restart","session","member","canvas"] as const)("closes a real run peer on %s and never re-admits it",async(reason)=>{
  const identity=openIdentityStore(":memory:"),db=identity.db;
  cleanups.push(()=>db.close());
  const token=signInGoogle(identity,"fixture","fixture@example.test","fixture@example.test",null)!;
  const session=readAuthSession(identity,token)!;
  const scope={workspaceId:"personal",userId:session.userId};
  const store=new Store(scope,db);
  store.registerCanvas("one","One");store.registerCanvas("two","Two");
  const runId="r_"+"a".repeat(32);
  startAgentRun(identity,{...scope,runId,sessionId:session.id,canvasId:"one",tools:["get_canvas"]},300000);
  const actor={...scope,runId,sessionId:session.id,canvasId:"one",purpose:"run" as const,jobId:null};
  expect(mintSyncGrant(identity,{...actor,canvasId:"two"},"google")).toBeNull();
  const grant=mintSyncGrant(identity,actor,"google")!;
  const dir=mkdtempSync(join(dirname(process.env.STASH_CANVAS_DB!),"run-sync-"));
  const server=await startTestSync({identity,mode:"google",canonicalOrigin:origin,dbPath:join(dir,"canvas.db")});
  cleanups.push(()=>server.stop());
  const docName=name("personal","one"),doc=createCanvasDoc();
  const provider=new HocuspocusProvider({url:`ws://127.0.0.1:${server.port}`,name:docName,token:grant.token,document:doc});
  cleanups.push(()=>{provider.destroy();doc.destroy();});
  await until(()=>provider.isSynced);
  switch(reason){
    case "end":endAgentRun(identity,runId);break;
    case "restart":endAbandonedAgentRuns(identity);break;
    case "session":db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(Date.now(),session.id);break;
    case "member":db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(scope.userId);break;
    case "canvas":db.prepare("UPDATE canvases SET deleted_at='fixture' WHERE id='one'").run();break;
  }
  await until(()=>!server.hocuspocus.documents.get(docName)?.getConnectionsCount(),5000);
  expect(checkSyncGrant(identity,grant.token,"google")).toBeNull();
  expect(mintSyncGrant(identity,actor,"google")).toBeNull();
  expect(db.prepare("SELECT ended_at IS NOT NULL ended FROM agent_runs WHERE id=?").get(runId)?.ended).toBe(1);
});
