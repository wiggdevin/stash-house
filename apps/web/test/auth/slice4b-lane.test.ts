// @vitest-environment node
import { beforeEach,afterEach,expect,it,vi } from "vitest";
import { mkdirSync,mkdtempSync,writeFileSync } from "node:fs";
import { join,resolve } from "node:path";
import { NextRequest } from "next/server";
import { getIdentityStore,getStore,signInGoogle,readAuthSession,startAgentRun,endAgentRun,provisionWorkspace,randomAuthToken,SESSION_IDLE_MS } from "@stash/data";
import { proxy } from "@/proxy";
import { requestContext } from "@/lib/auth/context";
import * as boards from "@/app/api/boards/route";
import * as board from "@/app/api/boards/[id]/route";
import * as grant from "@/app/api/canvases/[canvasId]/sync-grant/route";
import * as chat from "@/app/api/agent/chat/route";
import * as view from "@/app/api/agent/view/route";
import * as search from "@/app/api/web-references/search/route";
const runId="r_"+"b".repeat(32);
let token:string, session:string, userId:string, sessionId:string, foreignBoard:string;
const origin="https://fixture.test";
beforeEach(()=>{
  const parent=resolve("../../.tmp/data-run-test");mkdirSync(parent,{recursive:true});
  const dir=mkdtempSync(join(parent,"authority-"));mkdirSync(join(dir,"library"));
  writeFileSync(join(dir,"library/library.json"),JSON.stringify({version:1,generated:"fixture",boards:[],items:[]}));
  for(const[k,v]of Object.entries({STASH_AUTH_MODE:"google",STASH_DB:join(dir,"stash.db"),STASH_CANVAS_DB:join(dir,"canvas.db"),STASH_STORE_MEDIA:join(dir,"store"),STASH_DATA_HOME:join(dir,"library"),STASH_PUBLIC_ORIGIN:origin,STASH_GOOGLE_CLIENT_ID:"fixture",STASH_GOOGLE_CLIENT_SECRET:"fixture",STASH_OWNER_EMAIL:"fixture@example.test",STASH_WEB_PORT:"5540",STASH_SYNC_URL:"ws://127.0.0.1:5541",NEXT_PUBLIC_STASH_SYNC_URL:"ws://127.0.0.1:5541"}))vi.stubEnv(k,v);
  const identity=getIdentityStore();
  session=signInGoogle(identity,"fixture","fixture@example.test","fixture@example.test",null)!;
  const actor=readAuthSession(identity,session)!;userId=actor.userId;sessionId=actor.id;
  const store=getStore({workspaceId:"personal",userId});store.registerCanvas("one","Fixture");store.registerCanvas("two","Fixture");
  store.createBoard({title:"Own"});
  provisionWorkspace(identity,userId,"other","Other");
  foreignBoard=getStore({workspaceId:"other",userId}).createBoard({title:"Foreign"}).id;
  token=startAgentRun(identity,{runId,workspaceId:"personal",userId,sessionId,canvasId:"one",tools:["list_boards","get_board","search_library","get_item","view_items","search_web_references"]},300000).token;
});
afterEach(()=>vi.unstubAllEnvs());
const req=(path="/api/boards",method="GET",edit:(h:Headers)=>void=()=>{})=>{
  const headers=new Headers({host:"127.0.0.1:5540","x-stash-agent-run":runId,"x-stash-agent-credential":token,
    "x-forwarded-for":"127.0.0.1","x-forwarded-host":"127.0.0.1:5540","x-forwarded-port":"5540","x-forwarded-proto":"http"});
  edit(headers);return new NextRequest("http://127.0.0.1:5540"+path,{method,headers});
};
function snapshots(){
  const db=getIdentityStore().db;
  const rows=(tables:string[])=>JSON.stringify(tables.map(t=>db.prepare("SELECT * FROM "+t+" ORDER BY rowid").all()));
  return {business:rows(["boards","items","saves","canvases","generation_jobs","generation_spend","agent_conversations"]),authority:rows(["agent_runs","sync_grants","sessions","workspace_members"])};
}
function denied(r:NextRequest){
  const prev=snapshots();
  expect(proxy(r).status).toBe(403);
  let status=0;try{requestContext(r);}catch(e){status=(e as {status?:number}).status??0;}
  expect(status).toBe(403);const next=snapshots();expect(next.business===prev.business).toBe(true);expect(next.authority===prev.authority).toBe(true);
}
it("verified lane reads the own board only, without touching the session",async()=>{
  const r=req();const prev=snapshots();
  expect(proxy(r).headers.get("x-middleware-next")).toBe("1");
  expect((await boards.GET(r)).status).toBe(200);
  expect((await board.GET(req("/api/boards/"+foreignBoard),{params:Promise.resolve({id:foreignBoard})})).status).toBe(404);
  const next=snapshots();expect(next.business===prev.business).toBe(true);expect(next.authority===prev.authority).toBe(true);
});
it.each(["cookie","origin","authorization","sec-fetch-mode","x-stash-workspace","forwarded","tailscale-user","x-forwarded-proto","x-forwarded-for","x-forwarded-port","x-forwarded-host"])("refuses inconsistent or mixed header %s",name=>{
  denied(req(undefined,"GET",h=>h.set(name,"fixture")));
});
it("refuses public host",()=>denied(req(undefined,"GET",h=>h.set("host",new URL(origin).host))));
it("refuses missing credential",()=>denied(req(undefined,"GET",h=>h.delete("x-stash-agent-credential"))));
it("refuses wrong credential",()=>denied(req(undefined,"GET",h=>h.set("x-stash-agent-credential",randomAuthToken()))));
it("refuses ambiguous credentials",()=>denied(req(undefined,"GET",h=>h.append("x-stash-agent-credential",randomAuthToken()))));
it("refuses ended run",()=>{endAgentRun(getIdentityStore(),runId);denied(req());});
it("refuses revoked session",()=>{getIdentityStore().db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(Date.now(),sessionId);denied(req());});
it("refuses removed member",()=>{getIdentityStore().db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(userId);denied(req());});
it("refuses disabled user",()=>{getIdentityStore().db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(userId);denied(req());});
it("refuses idle, absolute and run deadlines",()=>{
  const db=getIdentityStore().db;const now=Date.now();
  db.prepare("UPDATE sessions SET last_seen_at=? WHERE id=?").run(now-SESSION_IDLE_MS,sessionId);denied(req());
  db.prepare("UPDATE sessions SET last_seen_at=?,expires_at=? WHERE id=?").run(now,now,sessionId);denied(req());
  db.prepare("UPDATE sessions SET expires_at=? WHERE id=?").run(now+3600000,sessionId);
  db.prepare("UPDATE agent_runs SET deadline_at=? WHERE id=?").run(now,runId);denied(req());
});
it.each([["/api/boards","HEAD"],["/api/boards","OPTIONS"],["/api/boards","POST"],["/api/generate","POST"],["/api/makes","GET"],["/api/w/other/boards","GET"],["/api/items?workspaceId=other","GET"],["/api/items/a?use=make","GET"],["/api/items/a/doc?raw=1","GET"],["/api/canvases/two/sync-grant","POST"]])("refuses excluded lane operation %s %s",(path,method)=>denied(req(path,method)));
it("mints only the stored canvas run grant",async()=>{
  const path="/api/canvases/one/sync-grant";
  expect(proxy(req(path,"POST")).headers.get("x-middleware-next")).toBe("1");
  expect((await grant.POST(req(path,"POST"),{params:Promise.resolve({canvasId:"one"})})).status).toBe(200);
  expect((await grant.POST(req(path,"POST"),{params:Promise.resolve({canvasId:"two"})})).status).toBe(403);
  const row=getIdentityStore().db.prepare("SELECT purpose,run_id FROM sync_grants").get();
  expect(row?.purpose).toBe("run");expect(row?.run_id===runId).toBe(true);
});
it("operator session passes chat only, not run-sensitive view/search",async()=>{
  const r=(path:string)=>new NextRequest(origin+path,{method:"POST",headers:{host:"fixture.test",origin,cookie:"__Host-stash_session="+session,"x-stash-workspace":"personal","content-type":"application/json"},body:"{}"});
  expect((await chat.POST(r("/api/agent/chat"))).status).toBe(400);
  expect((await view.POST(r("/api/agent/view"))).status).toBe(403);
  expect((await search.POST(r("/api/web-references/search"))).status).toBe(403);
});
it("unchanged session routes keep their allowed and refused fixture calls",async()=>{
  const {AgentStore,createInvitation,acceptInvitation}=await import("@stash/data");
  const {FIXTURES}=await import("@stash/schema/fixtures");
  const {agentGlobals}=await import("@/agent-server/state");
  const {LISTING,DETAIL,image,jpeg}=await import("../maker/web-refs/helpers");
  const identity=getIdentityStore(),actor=readAuthSession(identity,session)!;
  const invite=createInvitation(identity,actor,"personal","member@example.test")!;
  const member=signInGoogle(identity,"member","member@example.test","fixture@example.test",null)!;
  expect(acceptInvitation(identity,readAuthSession(identity,member)!,invite.token)).toBe(true);
  const r=(path:string,method="GET",body?:unknown,token?:string)=>new NextRequest(origin+path,{method,headers:{host:"fixture.test","x-stash-workspace":"personal",...(token?{cookie:"__Host-stash_session="+token}:{}),...(method==="GET"?{}:{origin,"content-type":"application/json"})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const store=getStore({workspaceId:"personal",userId}),agent=new AgentStore(store);
  const conversation=agent.createConversation("library","Fixture");
  const models=await import("@/app/api/agent/models/route");
  const convs=await import("@/app/api/agent/conversations/route");
  const conv=await import("@/app/api/agent/conversations/[id]/route");
  for(const [path,handler] of [["/api/agent/models",models.GET],["/api/agent/conversations?scope=library",convs.GET]] as const){
    expect((await handler(r(path,"GET",undefined,session))).status).toBe(200);
    expect((await handler(r(path,"GET",undefined,member))).status).toBe(403);
  }
  const ctx={params:Promise.resolve({id:conversation.id})},conversationPath="/api/agent/conversations/"+conversation.id+"?scope=library";
  expect((await conv.GET(r(conversationPath,"GET",undefined,session),ctx)).status).toBe(200);
  expect((await conv.GET(r(conversationPath,"GET",undefined,member),ctx)).status).toBe(403);
  const ids=["u_"+"a".repeat(32),"u_"+"b".repeat(32)];
  store.putItem({...FIXTURES.image,id:ids[0]!});store.putItem({...FIXTURES.image,id:ids[1]!});
  const direction=await import("@/app/api/inspo/direction/route");
  expect((await direction.POST(r("/api/inspo/direction","POST",{itemIds:ids},member))).status).toBe(200);
  expect((await direction.POST(r("/api/inspo/direction","POST",{itemIds:ids}))).status).toBe(401);
  const page=vi.fn(async(path:string)=>path.startsWith("/sites/")?DETAIL():LISTING());
  (globalThis as Record<symbol,unknown>)[Symbol.for("stash.web-refs.client")]={page};
  vi.stubGlobal("fetch",vi.fn(async()=>image(jpeg(440,330))));
  const runTools=["list_boards","get_board","search_library","get_item","view_items","search_web_references"];
  agentGlobals().runs.set(runId,{runId,scope:"canvas:one",storeScope:{workspaceId:"personal",userId},tools:new Set(runTools),closed:false} as never);
  try{
    const searchRequest=(body:unknown)=>new NextRequest("http://127.0.0.1:5540/api/web-references/search",{method:"POST",headers:{host:"127.0.0.1:5540","content-type":"application/json","x-stash-agent-run":runId,"x-stash-agent-credential":token},body:JSON.stringify(body)});
    const result=await search.POST(searchRequest({q:"portfolio",limit:1}));
    expect(result.status).toBe(200);
    const setId=(await result.json()).id as string,setPath="/api/web-references/"+setId;
    const set=await import("@/app/api/web-references/[setId]/route");
    const thumb=await import("@/app/api/web-references/[setId]/[index]/thumb/route");
    const save=await import("@/app/api/web-references/[setId]/[index]/save/route");
    const params={params:Promise.resolve({setId,index:"0"})};
    expect((await set.GET(r(setPath,"GET",undefined,session),params)).status).toBe(200);
    expect((await set.GET(r(setPath,"GET",undefined,member),params)).status).toBe(404);
    expect((await thumb.GET(r(setPath+"/0/thumb","GET",undefined,session),params)).status).toBe(200);
    expect((await thumb.GET(r(setPath+"/0/thumb","GET",undefined,member),params)).status).toBe(403);
    expect((await save.POST(r(setPath+"/0/save","POST",undefined,member),params)).status).toBe(403);
    const saved=await save.POST(r(setPath+"/0/save","POST",undefined,session),params);
    expect([200,201].includes(saved.status)).toBe(true);
    expect(page).toHaveBeenCalled();
  }finally{
    delete (globalThis as Record<symbol,unknown>)[Symbol.for("stash.web-refs.client")];
    agentGlobals().runs.delete(runId);vi.unstubAllGlobals();
  }
});


it("view handler independently refuses mismatched live run scope after the policy passed",async()=>{
  const {agentGlobals}=await import("@/agent-server/state");
  const {enforcePolicy}=await import("@/lib/auth/route-boundary");
  const tools=new Set(["list_boards","get_board","search_library","get_item","view_items","search_web_references"]);
  const request=new NextRequest("http://127.0.0.1:5540/api/agent/view",{method:"POST",headers:{host:"127.0.0.1:5540","content-type":"application/json","x-stash-agent-run":runId,"x-stash-agent-credential":token},body:JSON.stringify({items:[{itemId:"missing-fixture"}]})});
  expect(()=>enforcePolicy(request,"operator","/api/agent/view","POST")).not.toThrow();
  agentGlobals().runs.set(runId,{runId,scope:"canvas:two",storeScope:{workspaceId:"personal",userId},tools,closed:false} as never);
  const before=snapshots();
  try{
    expect((await view.POST(request)).status).toBe(403);
    const after=snapshots();
    expect(after.business===before.business&&after.authority===before.authority).toBe(true);
  }finally{agentGlobals().runs.delete(runId);}
});
it("proxy and policy independently reject a browser operator at run-only view",async()=>{
  const {enforcePolicy}=await import("@/lib/auth/route-boundary");
  const headers={host:"fixture.test",origin,cookie:"__Host-stash_session="+session,"x-stash-workspace":"personal"};
  const browser=new NextRequest(origin+"/api/w/personal/agent/view",{method:"POST",headers});
  expect(proxy(browser).status).toBe(403);
  const handler=new NextRequest(origin+"/api/agent/view",{method:"POST",headers});
  expect(()=>enforcePolicy(handler,"operator","/api/agent/view","POST")).toThrow(/forbidden/);
});

it("policy rejects an unsupported credential kind instead of treating it as a session",async()=>{
  const context=await import("@/lib/auth/context");
  const {enforcePolicy}=await import("@/lib/auth/route-boundary");
  const spy=vi.spyOn(context,"requestContext").mockReturnValue({credentialKind:"unsupported",workspaceId:"personal",userId,role:"owner",sessionId} as never);
  try{expect(()=>enforcePolicy(req(),"shared","/api/boards","GET")).toThrow(/forbidden/);}
  finally{spy.mockRestore();}
});
it("grant handler refuses an unsupported context independently of the policy",async()=>{
  const context=await import("@/lib/auth/context");
  const sessionContext={credentialKind:"session",workspaceId:"personal",userId,role:"owner",sessionId} as const;
  const spy=vi.spyOn(context,"requestContext").mockReturnValueOnce(sessionContext).mockReturnValue({...sessionContext,credentialKind:"unsupported"} as never);
  const path="/api/canvases/one/sync-grant";
  const request=new NextRequest(origin+path,{method:"POST",headers:{host:"fixture.test",origin,cookie:"__Host-stash_session="+session,"x-stash-workspace":"personal"}});
  try{
    expect((await grant.POST(request,{params:Promise.resolve({canvasId:"one"})})).status).toBe(403);
    expect(getIdentityStore().db.prepare("SELECT count(*) n FROM sync_grants").get()?.n).toBe(0);
  }finally{spy.mockRestore();}
});
it("search_library similarTo reads the own store's neighbours; a repeated key or a run without search_library is refused",async()=>{
  const items=await import("@/app/api/items/route");
  const {FIXTURES}=await import("@stash/schema/fixtures");
  const store=getStore({workspaceId:"personal",userId});
  const ids=["u_"+"c".repeat(32),"u_"+"d".repeat(32)];
  for(const id of ids)store.putItem({...FIXTURES.image,id});
  const path="/api/items?similarTo="+ids[0]+"&limit=5";
  expect(proxy(req(path)).headers.get("x-middleware-next")).toBe("1");
  const ok=await items.GET(req(path));
  expect(ok.status).toBe(200);
  expect((await ok.json()).items.map((i:{id:string})=>i.id)).toEqual([ids[1]]);
  denied(req(path+"&similarTo="+ids[1]));
  const other="r_"+"e".repeat(32);
  const otherToken=startAgentRun(getIdentityStore(),{runId:other,workspaceId:"personal",userId,sessionId,canvasId:"one",tools:["list_boards"]},300000).token;
  denied(req(path,"GET",h=>{h.set("x-stash-agent-run",other);h.set("x-stash-agent-credential",otherToken);}));
  // get_board also reads GET /api/items, but similarTo is search_library's only (Astra review WARN 1).
  const boardRun="r_"+"f".repeat(32);
  const boardToken=startAgentRun(getIdentityStore(),{runId:boardRun,workspaceId:"personal",userId,sessionId,canvasId:"one",tools:["get_board"]},300000).token;
  const asBoardRun=(h:Headers)=>{h.set("x-stash-agent-run",boardRun);h.set("x-stash-agent-credential",boardToken);};
  expect(proxy(req("/api/items?board="+foreignBoard,"GET",asBoardRun)).headers.get("x-middleware-next")).toBe("1");
  denied(req(path,"GET",asBoardRun));
});
