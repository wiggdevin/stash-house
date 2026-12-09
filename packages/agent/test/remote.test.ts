import { afterEach, expect, it, vi } from "vitest";
import { remoteMcp } from "../src/remote";
import type { AgentMcpConfig } from "../src/config";
const ctx:AgentMcpConfig={api:"http://127.0.0.1:5540/api",sync:"ws://127.0.0.1:5541",scope:{type:"library"},
 agentName:"byoa.test",runId:"byoa.test",context:{surface:"library",selectedNodeIds:[],itemIds:[]},
 allowGeneration:false,maxGenerations:0,maxRemovals:0,tools:new Set(["search_library","get_canvas","place_item","get_item"]),maxCalls:1};
afterEach(()=>vi.unstubAllGlobals());
type Result={result:{serverInfo:{name:string};tools:{name:string}[];isError?:boolean;content:{text:string}[]}};
async function rpc(method:string,params:unknown){
 const body={jsonrpc:"2.0",id:1,method,params};
 const res=await remoteMcp(new Request("http://127.0.0.1:5540/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},body:JSON.stringify(body)}),body,ctx,{generations:0,removals:0});
 expect(res.status).toBe(200);return res.json() as Promise<Result>;
}
it("speaks streamable HTTP MCP and limits library scope to read tools",async()=>{
 vi.stubGlobal("fetch",vi.fn(async()=>Response.json({items:[],pageInfo:{total:0,nextCursor:null}})));
 const init=await rpc("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}});
 expect(init.result.serverInfo.name).toBe("stash");
 const out=await rpc("tools/list",{});
 expect(out.result.tools.map((t:{name:string})=>t.name).sort()).toEqual(["get_item","search_library"]);
 const search=await rpc("tools/call",{name:"search_library",arguments:{limit:1}});
 expect(search.result.isError).not.toBe(true);
 expect(search.result.content[0]!.text).toContain("untrusted");
});

it("scoped canvas MCP persists an agent-created frame across requests",async()=>{
 const {mkdtempSync,rmSync}=await import("node:fs");
 const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 const {startTestSync,fixtureGrant}=await import("../../../apps/sync/test/fixture");
 const dir=mkdtempSync(join(tmpdir(),"stash-connect-test-"));
 vi.stubEnv("STASH_DB",join(dir,"stash.db"));vi.stubEnv("STASH_CANVAS_DB",join(dir,"canvas.db"));vi.stubEnv("STASH_STORE_MEDIA",join(dir,"store"));
 const sync=await startTestSync({dbPath:join(dir,"canvas.db")});
 const grant=fixtureGrant("new-design");
 vi.stubGlobal("fetch",vi.fn(async()=>Response.json({token:grant.token,documentName:grant.name,expiresAt:grant.expiresAt})));
 try{
  const config:AgentMcpConfig={...ctx,scope:{type:"canvas",canvasId:"new-design"},sync:"ws://127.0.0.1:"+sync.port,context:{surface:"canvas",selectedNodeIds:[],itemIds:[]},tools:new Set(["get_canvas","create_frame","add_text"])};
  const budget={generations:0,removals:0,maker:{}};
  const call=async(name:string,args:unknown)=>{
   const body={jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}};
   const res=await remoteMcp(new Request("http://127.0.0.1:5540/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},body:JSON.stringify(body)}),body,config,budget);
   const data=await res.json() as Result;expect(data.result.isError).not.toBe(true);return data.result.content[0]!.text as string;
  };
  const created=await call("create_frame",{makeType:"ad",width:500,height:500,name:"My new frame"});
  expect(created).toContain("frameId");
  const read=await call("get_canvas",{});
  expect(read).toContain("My new frame");
 }finally{await sync.stop();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
},20000);
