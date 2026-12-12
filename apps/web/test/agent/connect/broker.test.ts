import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { resetBrokerForTests } from "../../../src/agent-server/connect/broker";
const remote = vi.hoisted(()=>vi.fn(async()=>Response.json({ok:true})));
vi.mock("@stash/agent/remote",()=>({remoteMcp:remote}));
const url="http://127.0.0.1:5340/api/agent/connect";
function req(body?:unknown,headers:Record<string,string>={}){
  return new Request(url,{...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)}),headers:{"content-type":"application/json",...headers}});
}
const session=()=>GET(req()).headers.get("set-cookie")!.split(";")[0]!;
const creation=async(cookie:string,kind:"mcp"|"companion"="mcp",scope:unknown={type:"library"})=>{
  const res=await POST(req({action:"create",name:"My agent",kind,scope},{cookie}));
  expect(res.status).toBe(200);return res.json();
};
const rpc={jsonrpc:"2.0",id:1,method:"tools/list",params:{}};
const auth=(token:string)=>({authorization:"Bearer "+token});
beforeEach(()=>{vi.stubEnv("STASH_ENABLE_BYOA","1");vi.stubEnv("STASH_WEB_PORT","5910"); resetBrokerForTests();remote.mockClear();});
afterEach(()=>vi.unstubAllEnvs());
describe("bring your own agent",()=>{
  it("creates a private browser-owned connection, returns a token once, and revokes access",async()=>{
    const cookie=session(), other=session();
    const c=await creation(cookie);
    const owner=await GET(req(undefined,{cookie})).json();
    expect(owner.connections).toHaveLength(1);
    expect(JSON.stringify(owner)).not.toContain(c.token);
    expect((await GET(req(undefined,{cookie:other})).json()).connections).toEqual([]);
    expect((await POST(req({action:"revoke",id:c.connection.id},{cookie:other}))).status).toBe(404);
    expect((await mcp(req(rpc,auth(c.token)))).status).toBe(200);
    const cfg=remote.mock.calls[0] as unknown as [unknown,unknown,{scope:unknown;allowGeneration:boolean;tools:Set<string>}];
    expect(cfg[2].scope).toEqual({type:"library"});
    expect(cfg[2].allowGeneration).toBe(false);
    expect(cfg[2].tools.has("remove_nodes")).toBe(false);
    expect(cfg[2].tools.has("generate_image")).toBe(false);
    await POST(req({action:"revoke",id:c.connection.id},{cookie}));
    expect((await mcp(req(rpc,auth(c.token)))).status).toBe(401);
  });
  it("pairs a local worker, returns a single-use job token and ends its tool access at completion",async()=>{
    const cookie=session(); const c=await creation(cookie,"companion",{type:"canvas",canvasId:"main"});
    expect((await mcp(req(rpc,auth(c.token)))).status).toBe(401);
    expect((await POST(req({action:"send",id:c.connection.id,message:"Create a poster frame"},{cookie}))).status).toBe(200);
    const result=await worker(req({action:"poll"},auth(c.token)));const {job}=await result.json();
    expect(job.message).toBe("Create a poster frame");
    expect(job.scope).toEqual({type:"canvas",canvasId:"main"});
    expect((await worker(req({action:"poll"},auth(c.token))).then(r=>r.json())).job).toBeNull();
    const {token:runToken}=await worker(req({action:"approve",jobId:job.id},auth(c.token))).then(r=>r.json());
    expect((await mcp(req(rpc,auth(runToken)))).status).toBe(200);
    const finished=await worker(req({action:"finish",jobId:job.id,ok:true,text:"Frame created"},auth(c.token)));
    expect(finished.status).toBe(200);
    expect((await mcp(req(rpc,auth(runToken)))).status).toBe(401);
    const list=await GET(req(undefined,{cookie})).json();
    expect(list.connections[0].job).toMatchObject({status:"done",text:"Frame created"});
    expect(JSON.stringify(list)).not.toContain(runToken);
  });
  it("cancels a job and invalidates its token before another request can run",async()=>{
    const cookie=session();const c=await creation(cookie,"companion");
    await POST(req({action:"send",id:c.connection.id,message:"First"},{cookie}));
    const {job}=await worker(req({action:"poll"},auth(c.token))).then(r=>r.json());
    await POST(req({action:"cancel",id:c.connection.id},{cookie}));
    expect((await worker(req({action:"approve",jobId:job.id},auth(c.token)))).status).toBe(409);
    expect((await worker(req({action:"finish",jobId:job.id,ok:true,text:"late"},auth(c.token)))).status).toBe(409);
  });
  it("does not expose feature routes when disabled",async()=>{
    vi.stubEnv("STASH_ENABLE_BYOA","0");expect(GET(req()).status).toBe(404);expect((await mcp(req(rpc))).status).toBe(404);
  });
});

it("serializes parallel tool calls and rechecks a revoked queued connection",async()=>{
 const cookie=session();const c=await creation(cookie);
 let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 remote.mockImplementationOnce(async()=>{await gate;return Response.json({ok:true});});
 const first=mcp(req(rpc,auth(c.token)));
 await vi.waitFor(()=>expect(remote).toHaveBeenCalledTimes(1));
 const second=mcp(req(rpc,auth(c.token)));
 await POST(req({action:"revoke",id:c.connection.id},{cookie}));
 release();
 expect((await first).status).toBe(200);
 expect((await second).status).toBe(401);
 expect(remote).toHaveBeenCalledTimes(1);
});
it("denies a cancelled approved job and expires a connection",async()=>{
 const cookie=session();const c=await creation(cookie,"companion");
 await POST(req({action:"send",id:c.connection.id,message:"Work"},{cookie}));
 const {job}=await worker(req({action:"poll"},auth(c.token))).then(r=>r.json());
 expect(job.token).toBeUndefined();
 const {token}=await worker(req({action:"approve",jobId:job.id},auth(c.token))).then(r=>r.json());
 expect((await worker(req({action:"status",jobId:job.id},auth(c.token))).then(r=>r.json())).active).toBe(true);
 await POST(req({action:"cancel",id:c.connection.id},{cookie}));
 expect((await worker(req({action:"status",jobId:job.id},auth(c.token))).then(r=>r.json())).active).toBe(false);
 expect((await mcp(req(rpc,auth(token)))).status).toBe(401);
 vi.spyOn(Date,"now").mockReturnValue(Date.now()+25*3600_000);
 try{expect((await worker(req({action:"poll"},auth(c.token)))).status).toBe(401);}finally{vi.restoreAllMocks();}
});
it("counts card tool calls against the 120 call budget",async()=>{
 const cookie=session();const c=await creation(cookie,"mcp",{type:"canvas",canvasId:"main"});
 const card=(name:string)=>mcp(req({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{}}},auth(c.token)));
 const names=["add_card","update_card","add_card_row","set_card_row"];
 for(let i=0;i<120;i++)expect((await card(names[i%4]!)).status).toBe(200);
 expect((await card("add_card")).status).toBe(429);
 expect(remote).toHaveBeenCalledTimes(120);
 const cfg=remote.mock.calls[0] as unknown as [unknown,unknown,{tools:Set<string>;maxRemovals:number;maxGenerations:number;allowGeneration:boolean}];
 for(const n of names)expect(cfg[2].tools.has(n)).toBe(true);
 expect(cfg[2]).toMatchObject({allowGeneration:false,maxGenerations:0,maxRemovals:0});
});
it("blocks foreign requests and enforces the per-browser connection cap",async()=>{
 const cookie=session();
 expect((await POST(req({action:"create",name:"New",kind:"mcp",scope:{type:"library"}},{cookie,origin:"https://example.com"}))).status).toBe(403);
 for(let i=0;i<8;i++)await creation(cookie);
 expect((await POST(req({action:"create",name:"New",kind:"mcp",scope:{type:"library"}},{cookie}))).status).toBe(429);
});
