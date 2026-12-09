// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { acceptInvitation, createInvitation, getIdentityStore, getStore, provisionWorkspace, readAuthSession, signInGoogle } from "@stash/data";
import { proxy } from "@/proxy";
import { requestStoreScope, resolveRequestContext } from "@/lib/auth/context";
import * as boards from "@/app/api/boards/[id]/route";
import * as storeMedia from "@/app/media/store/[...path]/route";
import * as saved from "@/app/api/saves/route";
import * as component from "@/app/api/inspo/components/route";

const origin = "https://scope.fixture.test";
const ownerEmail = "owner@example.test";
const header = "x-stash-workspace";
let owner: string, member: string, ownerId: string, memberId: string;
function req(path: string, token?: string, method = "GET", body?: unknown, scope = "personal") {
  return new NextRequest(origin + path, {method, headers: {
    host: new URL(origin).host, ...(token ? {cookie: "__Host-stash_session=" + token} : {}),
    ...(scope ? {[header]: scope} : {}), ...(method === "GET" ? {} : {origin, "content-type": "application/json"}),
  }, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
}
beforeEach(() => {
  const parent = resolve("../../.tmp/data-slice3a");
  mkdirSync(parent, {recursive: true});
  const dir = mkdtempSync(join(parent, "route-test-"));
  mkdirSync(join(dir,"library"));
  writeFileSync(join(dir,"library","library.json"),JSON.stringify({version:1,generated:"2026-12-08",boards:[],items:[]}));
  for (const [key,value] of Object.entries({
    STASH_DATA_HOME: join(dir,"library"), STASH_DB: join(dir,"stash.db"), STASH_CANVAS_DB: join(dir,"canvas.db"), STASH_STORE_MEDIA: join(dir,"store"),
    STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_OWNER_EMAIL: ownerEmail,
    STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
  })) vi.stubEnv(key,value);
  const store = getIdentityStore();
  owner = signInGoogle(store,"fixture-owner",ownerEmail,ownerEmail,null)!;
  const session = readAuthSession(store,owner)!;
  ownerId = session.userId;
  const invitation = createInvitation(store,session,"personal","member@example.test")!;
  member = signInGoogle(store,"fixture-member","member@example.test",ownerEmail,null)!;
  const actor = readAuthSession(store,member)!;
  memberId = actor.userId;
  expect(acceptInvitation(store,actor,invitation.token)).toBe(true);
  expect(provisionWorkspace(store,ownerId,"other","Other")).toBe(true);
});
afterEach(()=>vi.unstubAllEnvs());

it("requires a named scope and replaces the inbound scope on scoped requests", () => {
  expect(resolveRequestContext(req("/api/boards",owner,"GET",undefined,"")).ok).toBe(false);
  expect(()=>requestStoreScope(req("/api/boards",owner,"GET",undefined,""))).toThrow(/forbidden/);
  const res = proxy(req("/api/w/other/boards",owner));
  expect(res.headers.get("x-middleware-rewrite")).toContain("/api/boards");
  expect(res.headers.get("x-middleware-request-"+header)).toBe("other");
  expect(proxy(req("/api/boards",owner)).status).toBe(403);
  expect(proxy(req("/api/w/other/boards",member)).status).toBe(403);
  expect(proxy(req("/api/w/%2F/boards",owner)).status).toBe(403);
  for(const path of ["/api/auth/google/start","/_next/static/chunks/fixture.js"]) {
    expect(proxy(req(path,owner)).headers.has("x-middleware-request-"+header)).toBe(false);
  }
  expect(proxy(req("/boards",member)).headers.get("location")).toBe(origin+"/w/personal");
  expect(proxy(req("/boards",owner)).headers.get("location")).toBe(origin+"/auth/account");
});
it("reads only the selected workspace and checks destructive roles before resource lookup", async ()=>{
  const personal = getStore({workspaceId:"personal",userId:ownerId}).createBoard({title:"Personal sentinel"});
  const other = getStore({workspaceId:"other",userId:ownerId}).createBoard({title:"Other sentinel"});
  const ctx = (id:string)=>({params:Promise.resolve({id})});
  expect((await boards.GET(req("/api/boards/"+personal.id),ctx(personal.id))).status).toBe(401);
  expect((await boards.GET(req("/api/boards/"+personal.id,member),ctx(personal.id))).status).toBe(200);
  const denied = await boards.DELETE(req("/api/boards/"+personal.id,member,"DELETE"),ctx(personal.id));
  expect(denied.status).toBe(403);
  const foreign = await boards.GET(req("/api/boards/"+other.id,owner),ctx(other.id));
  const missing = await boards.GET(req("/api/boards/missing",owner),ctx("missing"));
  expect(foreign.status).toBe(404);
  expect(await foreign.text()).toBe(await missing.text());
  expect(getStore({workspaceId:"personal",userId:ownerId}).getBoard(personal.id)).toEqual(personal);
  expect(getStore({workspaceId:"other",userId:ownerId}).getBoard(other.id)).toEqual(other);
});
it("fences store media at the handler",async()=>{
  expect((await storeMedia.GET(req("/media/store/nonexistent",owner),{params:Promise.resolve({path:["nonexistent"]})})).status).toBe(403);
});
it("denies component provider work to a member before input lookup",async()=>{
  expect((await component.POST(req("/api/inspo/components",member,"POST",{}))).status).toBe(403);
});
it("refuses an entire mixed-owner save deletion",async()=>{
  const store = getStore({workspaceId:"personal",userId:ownerId});
  const actor = getStore({workspaceId:"personal",userId:memberId});
  const board = store.createBoard({title:"Shared"});
  // Historical placeholders are valid fixture rows, not new references.
  const db = getIdentityStore().db;
  for (const [id,uid,ord] of [["one",ownerId,"a0"],["two",memberId,"a1"]]) {
    db.prepare("INSERT INTO saves(workspace_id,created_by,id,board_id,item_id,ord,saved_at) VALUES ('personal',?,?,?,?,?,?)").run(uid!,id!,board.id,id!,ord!,"2026-12-08");
  }
  const before = store.listSaves(board.id);
  expect((await saved.DELETE(req("/api/saves",member,"DELETE",{saveIds:["one","two"]}))).status).toBe(403);
  expect(actor.listSaves(board.id)).toEqual(before);
});
it("allows owner removal only and rejects a removed member's next request",async()=>{
  const {remove} = await import("@/lib/auth/membership-http") as unknown as {remove(req:Request):Promise<Response>};
  const {csrfToken} = await import("@/lib/auth/context");
  const request = (token:string) => {
    const r = req("/api/auth/memberships/remove",token,"POST",{workspaceId:"personal",userId:memberId});
    r.headers.set("x-stash-csrf",csrfToken(r));
    return r;
  };
  expect(typeof remove).toBe("function");
  expect((await remove(request(member))).status).toBe(403);
  expect((await remove(request(owner))).status).toBe(200);
  expect(proxy(req("/api/w/personal/boards",member)).status).toBe(403);
});
it("resolves registered canvases only and permits the same id in another workspace",()=>{
  const a=getStore({workspaceId:"personal",userId:ownerId});
  const b=getStore({workspaceId:"other",userId:ownerId});
  expect(()=>a.assertCanvasReference("fixture")).toThrow(/not found/);
  const db = getIdentityStore().db;
  expect(db.prepare("SELECT count(*) n FROM canvases").get()!.n).toBe(0);
  db.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES ('personal','fixture','A',?,'2026-12-08')").run(ownerId);
  expect(()=>b.assertCanvasReference("fixture")).toThrow(/not found/);
  db.prepare("INSERT INTO canvases(workspace_id,id,title,created_by,created_at) VALUES ('other','fixture','B',?,'2026-12-08')").run(ownerId);
  expect(()=>b.assertCanvasReference("fixture")).not.toThrow();
  db.prepare("UPDATE canvases SET deleted_at='2026-12-08' WHERE workspace_id='other'").run();
  expect(()=>b.assertCanvasReference("fixture")).toThrow(/not found/);
});
it("recovers every outstanding requester including inactive members and preserves charged spend", async()=>{
  const data = await import("@stash/data");
  const maintenance = (data as unknown as {recoverOutstandingGeneration(store: ReturnType<typeof getIdentityStore>):unknown}).recoverOutstandingGeneration;
  const id = "g_"+"a".repeat(32);
  const db = getIdentityStore().db;
  for (const [workspace,user,status] of [["personal",ownerId,"initiated"],["personal",memberId,"in_progress"],["other",ownerId,"in_progress"]]) {
    const jobId=workspace==="other"?id:id.slice(0,-1)+(user===memberId?"b":"a");
    const job = {id:jobId,status,mode:"generate",provider:"mock",model:"fixture",prompt:"synthetic",sources:[],credits:1,
      itemId:"u_"+"e".repeat(32),canvasId:null,nodeId:null,requestedBy:"user",errorCode:null,createdAt:"2026-12-08",updatedAt:"2026-12-08"};
    db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?,?,?)").run(workspace!,user!,jobId,status!,"u_"+"e".repeat(32),null,JSON.stringify(job),"2026-12-08","2026-12-08");
    db.prepare("INSERT INTO generation_spend VALUES (?,?,?,?,?,?,?)").run(workspace!,user!,jobId,"2026-12-08","mock",1,"2026-12-08");
  }
  db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(memberId);
  expect(typeof maintenance).toBe("function");
  maintenance(getIdentityStore());
  expect(db.prepare("SELECT status FROM generation_jobs").all().map(r=>r.status)).toEqual(["failure","failure","failure"]);
  expect(db.prepare("SELECT count(*) n FROM generation_spend").get()!.n).toBe(2);
});

const allRoutes=import.meta.glob("../../src/app/**/route.ts");
type Handler=(req:Request, ctx:{params:Promise<Record<string,string|string[]>>})=>Response|Promise<Response>;
async function invoke(path:string, verb:string, request:Request) {
  const module=await allRoutes["../../src/app"+path+"/route.ts"]!() as Record<string,Handler>;
  return module[verb]!(request,{params:Promise.resolve({id:"missing",itemId:"missing",makeId:"missing",jobId:"missing",setId:"missing",index:"0",canvasId:"missing",nodeId:"missing",file:"missing",rev:"missing",path:["missing"]})});
}

it("denies every fenced and operator route through its exported handler before data lookup",async()=>{
  const {routePolicies,operatorFamilies}=await import("@/lib/auth/route-policy");
  const db=getIdentityStore().db;
  const a=getStore({workspaceId:"personal",userId:ownerId}).createBoard({title:"Personal sentinel"});
  const b=getStore({workspaceId:"other",userId:ownerId}).createBoard({title:"Other sentinel"});
  const snapshot=()=>{
    const rows=["boards","items","saves","workspace_members","canvases","generation_jobs","generation_spend","render_jobs","agent_conversations"].map(t=>db.prepare("SELECT * FROM "+t+" ORDER BY rowid").all());
    const values=JSON.stringify(rows);
    return {values,hash:createHash("sha256").update(values).digest("hex")};
  };
  const fakeFetch=vi.fn(async()=>Response.json({result:{structuredContent:{results:[]}}}));
  const providerKey=Symbol.for("stash.inspo.21st.deps");
  const providers=globalThis as typeof globalThis & {[providerKey]?:{fetch:typeof fetch;key:()=>string}};
  providers[providerKey]={fetch:fakeFetch as unknown as typeof fetch,key:()=>"fixture"};
  // Make the second actor an owner of a distinct synthetic workspace; operator owns another workspace.
  db.prepare("INSERT INTO workspaces VALUES ('third','Third',0)").run();
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('third',?,'owner',0,0)").run(memberId);
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('third',?,'member',0,0)").run(ownerId);
  const before=snapshot();
  for(const [path,verbs] of Object.entries(routePolicies)){
    for(const [verb,policy] of Object.entries(verbs)){
      const url=path.replace(/\[[^/]+\]/g,"missing");
      if(policy!=="auth"){
        expect((await invoke(path,verb,req(url,undefined,verb,verb==="GET"||verb==="HEAD"?undefined:{}))).status,path+" "+verb+" anonymous").toBe(401);
        expect(snapshot()).toEqual(before);
      }
      if(policy?.startsWith("fenced") || operatorFamilies.includes(path as never)){
        for(const [token,scope] of [[member,"personal"],[owner,"other"],[member,"third"],[owner,"third"]]){
          expect((await invoke(path,verb,req(url,token,verb,verb==="GET"||verb==="HEAD"?undefined:{q:"fixture"},scope))).status,path+" "+verb+" "+scope).toBe(403);
          expect(snapshot()).toEqual(before);
        }
      }
      if(policy==="owner"){
        expect((await invoke(path,verb,req(url,member,verb,verb==="GET"?undefined:{}))).status,path+" "+verb).toBe(403);
        expect(snapshot()).toEqual(before);
      }
    }
  }
  expect(fakeFetch).not.toHaveBeenCalled();
  expect((await component.POST(req("/api/inspo/components",owner,"POST",{q:"fixture"}))).status).toBe(200);
  expect(fakeFetch).toHaveBeenCalledTimes(1);
  delete providers[providerKey];
  expect(a.title).toBe("Personal sentinel");expect(b.title).toBe("Other sentinel");
});

it("a mutation awaiting its body cannot commit after member removal",async()=>{
  const {remove}=await import("@/lib/auth/membership-http");
  const {csrfToken}=await import("@/lib/auth/context");
  let body!:ReadableStreamDefaultController<Uint8Array>;
  const stream=new ReadableStream<Uint8Array>({start(c){body=c;}});
  const request=new Request(origin+"/api/boards",{method:"POST",headers:{host:new URL(origin).host,cookie:"__Host-stash_session="+member,origin,"content-type":"application/json",[header]:"personal"},body:stream,duplex:"half"} as RequestInit);
  const {POST}=await import("@/app/api/boards/route");
  const waiting=POST(request);
  const removal=req("/api/auth/memberships/remove",owner,"POST",{workspaceId:"personal",userId:memberId});
  removal.headers.set("x-stash-csrf",csrfToken(removal));
  expect((await remove(removal)).status).toBe(200);
  body.enqueue(new TextEncoder().encode(JSON.stringify({title:"Must not commit"})));body.close();
  expect((await waiting).status).toBe(403);
  expect(getStore({workspaceId:"personal",userId:ownerId}).listBoards()).toEqual([]);
});

it("registers canvas on POST, not GET or navigation",async()=>{
  const {GET,POST}=await import("@/app/api/canvases/route");
  expect(await (await GET(req("/api/canvases",owner))).json()).toEqual({canvases:[]});
  expect((await POST(req("/api/canvases",member,"POST",{id:"fixture",title:"Canvas"}))).status).toBe(201);
  expect(await (await GET(req("/api/canvases",owner))).json()).toEqual({canvases:[{id:"fixture",title:"Canvas"}]});
  expect(await (await GET(req("/api/canvases",owner,"GET",undefined,"other"))).json()).toEqual({canvases:[]});
});

it("compares foreign and missing nested private references equally",async()=>{
  const {buildUserItem}=await import("@stash/data");
  const other=getStore({workspaceId:"other",userId:ownerId});
  const self=getStore({workspaceId:"personal",userId:ownerId});
  const id="u_"+"a".repeat(32), foreign="u_"+"b".repeat(32), missing="u_"+"c".repeat(32);
  const item=buildUserItem({kind:"prompt",title:"Synthetic",payload:{text:"fixture"}});
  other.putItem({...item,id:foreign});
  const create=(itemId:string)=>({...item,id,provenance:{...item.provenance,derivedFrom:{itemId,part:null}}});
  expect(()=>self.putItem(create(foreign))).toThrow("not found");
  expect(()=>self.putItem(create(missing))).toThrow("not found");
  expect(self.listItems()).toEqual([]);
});

it("recovers render jobs of inactive and active users, preserving private requester details",async()=>{
 const {MakeStore,createRenderJob,recoverOutstandingRenders,getRenderJob}=await import("@stash/data");
 const ownerStore=getStore({workspaceId:"personal",userId:ownerId});
 const memberStore=getStore({workspaceId:"personal",userId:memberId});
 const otherStore=getStore({workspaceId:"other",userId:ownerId});
 const stores=[ownerStore,memberStore,otherStore];
 const jobs=stores.map((store,i)=>{
  store.registerCanvas("fixture","Canvas");
  const make=new MakeStore(store).ensure({canvasId:"fixture",frameId:"frame"+i,makeType:"clip",title:"Fixture"});
  return createRenderJob(store,make.id);
 });
 getIdentityStore().db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(memberId);
 expect(recoverOutstandingRenders(getIdentityStore())).toBe(3);
 expect(recoverOutstandingRenders(getIdentityStore())).toBe(0);
 expect(getRenderJob(ownerStore,jobs[0]!.id)?.status).toBe("failed");
 expect(getRenderJob(ownerStore,jobs[1]!.id)).toBeNull();
 expect(getRenderJob(otherStore,jobs[2]!.id)?.status).toBe("failed");
 expect(getIdentityStore().db.prepare("SELECT status FROM render_jobs").all().map(r=>r.status)).toEqual(["failed","failed","failed"]);
});

it("serves matching-workspace shared and self-only verbs with cross-workspace denial",async()=>{
  const boardRoutes=await import("@/app/api/boards/route");
  const itemRoutes=await import("@/app/api/items/route");
  const itemRoute=await import("@/app/api/items/[id]/route");
  const docRoute=await import("@/app/api/items/[id]/doc/route");
  const saveRoute=await import("@/app/api/saves/[id]/route");
  const favoriteRoutes=await import("@/app/api/favorites/route");
  const favorite=await import("@/app/api/favorites/[itemId]/route");
  const prefs=await import("@/app/api/boards/[id]/prefs/route");
  const pills=await import("@/app/api/pills/route");
  const pill=await import("@/app/api/pills/[id]/route");
  const recent=await import("@/app/api/searches/recent/route");
  const facets=await import("@/app/api/facets/route");
  const makes=await import("@/app/api/makes/route");
  const makeRoute=await import("@/app/api/makes/[makeId]/route");
  const canvases=await import("@/app/api/canvases/route");
  const duplicate=await import("@/app/api/boards/[id]/duplicate/route");
  const merge=await import("@/app/api/boards/[id]/merge/route");
  const ctx=(id:string)=>({params:Promise.resolve({id,itemId:id,makeId:id})});
  // Each member verb is first rejected in the other W, then allowed in personal. The authorized owner
  // has both memberships and checks foreign/missing resource equality below.
  async function run(verb:string,path:string,handler:(req:Request)=>Response|Promise<Response>,expected:number,body?:unknown,token=member) {
    expect((await handler(req(path,member,verb,body,"other"))).status,path+" cross W "+verb).toBe(403);
    const res=await handler(req(path,token,verb,body));
    expect(res.status,path+" "+verb).toBe(expected);
    return res;
  }
  const b=await (await run("POST","/api/boards",boardRoutes.POST,201,{title:"Member board"})).json();
  const boardId=b.board.id as string;
  const i=await (await run("POST","/api/items",itemRoutes.POST,201,{kind:"prompt",title:"Member item",payload:{text:"Synthetic"}})).json();
  const itemId=i.item.id as string;
  const j=await (await run("POST","/api/items",itemRoutes.POST,201,{kind:"prompt",title:"Member item two",payload:{text:"Synthetic 2"}})).json();
  await run("GET","/api/boards",boardRoutes.GET,200);
  await run("GET","/api/items",itemRoutes.GET,200);
  await run("GET","/api/boards/"+boardId,r=>boards.GET(r,ctx(boardId)),200);
  await run("PATCH","/api/boards/"+boardId,r=>boards.PATCH(r,ctx(boardId)),200,{title:"Renamed",cover:itemId});
  await run("GET","/api/items/"+itemId,r=>itemRoute.GET(r,ctx(itemId)),200);
  await run("PATCH","/api/items/"+itemId,r=>itemRoute.PATCH(r,ctx(itemId)),200,{title:"Edited"});
  await run("GET","/api/items/"+itemId+"/doc",r=>docRoute.GET(r,ctx(itemId)),200);
  const save=await (await run("POST","/api/saves",saved.POST,201,{boardId,itemIds:[itemId,j.item.id]})).json();
  const [a,z]=save.saves;
  await run("GET","/api/saves?boardId="+boardId,saved.GET,200);
  await run("GET","/api/saves?itemIds="+itemId,saved.GET,200);
  await run("GET","/api/saves/"+a.id,r=>saveRoute.GET(r,ctx(a.id)),200);
  await run("PATCH","/api/saves/"+a.id,r=>saveRoute.PATCH(r,ctx(a.id)),200,{before:z.id,after:null});
  await run("PUT","/api/favorites/"+itemId,r=>favorite.PUT(r,ctx(itemId)),200);
  expect(await (await run("GET","/api/favorites",favoriteRoutes.GET,200)).json()).not.toEqual(await (await favoriteRoutes.GET(req("/api/favorites",owner))).json());
  await run("DELETE","/api/favorites/"+itemId,r=>favorite.DELETE(r,ctx(itemId)),200);
  await run("GET","/api/boards/"+boardId+"/prefs",r=>prefs.GET(r,ctx(boardId)),200);
  await run("PUT","/api/boards/"+boardId+"/prefs",r=>prefs.PUT(r,ctx(boardId)),200,{sort:"random",seed:4});
  expect((await (await prefs.GET(req("/api/boards/"+boardId+"/prefs",owner),ctx(boardId))).json()).prefs.sort).not.toBe("random");
  const createdPill=await (await run("POST","/api/pills",pills.POST,201,{label:"My pill",filter:{boardIds:[boardId]}})).json();
  await run("GET","/api/pills",pills.GET,200);
  await run("PATCH","/api/pills/"+createdPill.pill.id,r=>pill.PATCH(r,ctx(createdPill.pill.id)),200,{label:"Changed"});
  await run("DELETE","/api/pills/"+createdPill.pill.id,r=>pill.DELETE(r,ctx(createdPill.pill.id)),200);
  await run("POST","/api/searches/recent",recent.POST,200,{q:"Private search"});
  const ownSearch=await (await run("GET","/api/searches/recent",recent.GET,200)).json();
  expect(JSON.stringify(ownSearch)).toContain("Private search");
  expect(JSON.stringify(await (await recent.GET(req("/api/searches/recent",owner))).json())).not.toContain("Private search");
  await run("DELETE","/api/searches/recent",recent.DELETE,200);
  await run("GET","/api/facets?board="+boardId,facets.GET,200);
  await run("GET","/api/items?board=made",itemRoutes.GET,200);
  await run("GET","/api/boards/made/prefs",r=>prefs.GET(r,ctx("made")),200);
  await run("PUT","/api/boards/made/prefs",r=>prefs.PUT(r,ctx("made")),200,{sort:"oldest"});
  await run("POST","/api/pills",pills.POST,201,{label:"Made filter",filter:{boardIds:["made"]}});
  await run("GET","/api/canvases",canvases.GET,200);
  await run("POST","/api/canvases",canvases.POST,201,{id:"fixture",title:"Fixture"});
  const make=await (await run("POST","/api/makes",makes.POST,201,{canvasId:"fixture",frameId:"frame",makeType:"clip",title:"Draft"})).json();
  await run("GET","/api/makes?canvasId=fixture",makes.GET,200);
  await run("GET","/api/makes/"+make.make.id,r=>makeRoute.GET(r,ctx(make.make.id)),200);
  await run("PATCH","/api/makes/"+make.make.id,r=>makeRoute.PATCH(r,ctx(make.make.id)),200,{title:"Changed make"});
  const dup=await (await run("POST","/api/boards/"+boardId+"/duplicate",r=>duplicate.POST(r,ctx(boardId)),201,{})).json();
  await run("POST","/api/boards/"+boardId+"/merge",r=>merge.POST(r,ctx(boardId)),200,{sourceIds:[dup.board.id],deleteSources:false},owner);
  // Same owner is an active member of both W. Hidden ids are indistinguishable from missing.
  for(const [path,id,handler] of [
    ["/api/boards/",boardId,boards.GET],["/api/items/",itemId,itemRoute.GET],
    ["/api/saves/",a.id,saveRoute.GET],["/api/makes/",make.make.id,makeRoute.GET],
  ] as const) {
    const f=await handler(req(path+id,owner,"GET",undefined,"other"),ctx(id));
    const m=await handler(req(path+"missing",owner,"GET",undefined,"other"),ctx("missing"));
    expect(f.status).toBe(404);expect(m.status).toBe(404);expect(await f.text()).toEqual(await m.text());
  }
  await run("DELETE","/api/saves",saved.DELETE,200,{saveIds:[a.id]});
  await run("DELETE","/api/makes/"+make.make.id,r=>makeRoute.DELETE(r,ctx(make.make.id)),200,undefined,owner);
  await run("DELETE","/api/items/"+itemId,r=>itemRoute.DELETE(r,ctx(itemId)),200,undefined,owner);
  await run("DELETE","/api/boards/"+boardId,r=>boards.DELETE(r,ctx(boardId)),200,undefined,owner);
});

it("keeps conversations operator-only and shared fonts/media accessible to members",async()=>{
  const {AgentStore}=await import("@stash/data");
  const list=await import("@/app/api/agent/conversations/route");
  const detail=await import("@/app/api/agent/conversations/[id]/route");
  const fonts=await import("@/app/api/fonts/route");
  const media=await import("@/app/media/library/[...path]/route");
  const mine=new AgentStore(getStore({workspaceId:"personal",userId:ownerId}));
  const other=new AgentStore(getStore({workspaceId:"other",userId:ownerId}));
  const conversation=mine.createConversation("library","Fixture conversation");
  const foreign=other.createConversation("library","Other conversation");
  const ctx=(id:string)=>({params:Promise.resolve({id})});
  expect((await list.GET(req("/api/agent/conversations?scope=library",owner))).status).toBe(200);
  expect((await detail.GET(req("/api/agent/conversations/"+conversation.id,owner),ctx(conversation.id))).status).toBe(200);
  const f=await detail.GET(req("/api/agent/conversations/"+foreign.id,owner),ctx(foreign.id));
  const m=await detail.GET(req("/api/agent/conversations/missing",owner),ctx("missing"));
  expect(f.status).toBe(404);expect(await f.text()).toBe(await m.text());
  expect((await detail.DELETE(req("/api/agent/conversations/"+conversation.id,member,"DELETE"),ctx(conversation.id))).status).toBe(403);
  expect((await detail.DELETE(req("/api/agent/conversations/"+conversation.id,owner,"DELETE"),ctx(conversation.id))).status).toBe(204);
  expect((await fonts.GET(req("/api/fonts",member))).status).toBe(200);
  writeFileSync(join(process.env.STASH_DATA_HOME!,"fixture.png"),Buffer.from([1,2,3]));
  const params={params:Promise.resolve({path:["fixture.png"]})};
  expect((await media.GET(req("/media/library/fixture.png",member),params)).status).toBe(200);
  expect((await media.HEAD(req("/media/library/fixture.png",member,"HEAD"),params)).status).toBe(200);
  expect((await media.GET(req("/media/library/fixture.png",member,"GET",undefined,"other"),params)).status).toBe(403);
});

it("authorizes cancellation against the live entry's workspace and requester",async()=>{
  const {clipGlobals,cancelRender,renderKey}=await import("@/maker/clip/server/jobs");
  const {cancelMotionRender}=await import("@/maker/motion/server/jobs");
  const ownerScope={workspaceId:"personal",userId:ownerId}, memberScope={workspaceId:"personal",userId:memberId};
  const otherScope={workspaceId:"other",userId:ownerId};
  const running=clipGlobals().running;
  const a=new AbortController(), b=new AbortController();
  const akey=renderKey(ownerScope,"fixture-a"), bkey=renderKey(memberScope,"fixture-b");
  try {
    running.set(akey,{...ownerScope,makeId:"fixture-a",abort:a,done:Promise.resolve()});
    running.set(bkey,{...memberScope,makeId:"fixture-b",abort:b,done:Promise.resolve()});
    expect(cancelRender("fixture-a",otherScope)).toBe(false);
    expect(()=>cancelRender("fixture-a",memberScope)).toThrow("forbidden");
    expect(a.signal.aborted).toBe(false);
    expect(cancelMotionRender("fixture-b",memberScope)).toBe(true);
    expect(b.signal.aborted).toBe(true);
    expect(cancelMotionRender("fixture-a",ownerScope)).toBe(true);
    expect(a.signal.aborted).toBe(true);
    const c=new AbortController();
    running.set(bkey,{...memberScope,makeId:"fixture-b",abort:c,done:Promise.resolve()});
    expect(cancelRender("fixture-b",ownerScope)).toBe(true);
    expect(c.signal.aborted).toBe(true);
  }finally{running.delete(akey);running.delete(bkey);}
});
