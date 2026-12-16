import { expect, it } from "vitest";
import { runJob } from "../../../../../tools/agent-connect/companion";
import { handleClaude } from "../../../src/agent-server/drivers/claude";
import type { Driver } from "../../../src/agent-server/drivers/types";
it("runs a restricted locally chosen driver and returns its answer without provider credentials",async()=>{
 const events=[
  {type:"system",subtype:"init",tools:["mcp__stash__search_library"],mcp_servers:[{name:"stash",status:"connected"}]},
  {type:"assistant",message:{content:[{type:"text",text:"I found a reference."}]}},
  {type:"result",subtype:"success",result:"I found a reference."},
 ];
 const driver:Driver={label:"Fake Claude",async prepare(i){
   expect(i.prompt).toBe("Find a reference");expect(i.allowed.has("search_library")).toBe(true);
   expect(i.allowed.has("remove_nodes")).toBe(false);
   expect(i.allowed.has("build_site")).toBe(false);
   expect(JSON.stringify(i.mcp)).not.toContain("fixture-token");
   return {launch:{bin:process.execPath,args:["-e",`for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e))`],env:{NODE_ENV:"test"},cwd:i.workRoot,stdin:i.prompt},handle:handleClaude};
 }};
 const out=await runJob(driver,"claude-sonnet-5-5","http://127.0.0.1:5340",{id:"job",message:"Find a reference",token:"fixture-token",scope:{type:"library"}});
 expect(out).toEqual({ok:true,text:"I found a reference."});
});
it("handles a locally authenticated Codex driver's event format",async()=>{
 const {handleCodex}=await import("../../../src/agent-server/drivers/codex");
 const events=[
  {type:"thread.started",thread_id:"a1b2c3d4-1234-1234-1234-123456789012"},
  {type:"item.completed",item:{type:"agent_message",text:"I arranged the frame."}},
  {type:"turn.completed"},
 ];
 const driver:Driver={label:"Fake Codex",async prepare(i){
  expect(i.model).toBe("gpt-6.3-astra");expect(i.allowed.has("create_frame")).toBe(true);
  for (const name of ["build_site","read_site","change_site","rebuild_site_section"] as const) expect(i.allowed.has(name)).toBe(false);
  expect(i.allowed.has("view_frame")).toBe(false);
  return {launch:{bin:process.execPath,args:["-e",`for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e))`],env:{NODE_ENV:"test"},cwd:i.workRoot,stdin:i.prompt},handle:handleCodex(["create_frame"])};
 }};
 expect(await runJob(driver,"gpt-6.3-astra","http://127.0.0.1:5340",{id:"job",message:"Arrange a frame",token:"fixture-token",scope:{type:"canvas"}})).toEqual({ok:true,text:"I arranged the frame."});
});
it("accepts Antigravity's existing scoped driver event format in a local companion",async()=>{
 const {handleAgy}=await import("../../../src/agent-server/drivers/agy");
 const events=[
  {event:"init",init:{model:"gemini-4-neon-high",tools:["mcp_stash_search_library"]}},
  {event:"step_update",step_update:{step_index:1,step_type:"agent_response",state:"DONE",text_delta:"Reference found."}},
  {event:"result",result:{status:"SUCCESS",response:"Reference found."}},
 ];
 const driver:Driver={label:"Fake Antigravity",async prepare(i){
  expect(i.model).toBe("gemini-4-neon-high");
  return {launch:{bin:process.execPath,args:["-e",`for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e))`],env:{NODE_ENV:"test"},cwd:i.workRoot,stdin:i.prompt},handle:handleAgy("gemini-4-neon-high",["search_library"])};
 }};
 expect(await runJob(driver,"gemini-4-neon-high","http://127.0.0.1:5340",{id:"job",message:"Find a reference",token:"fixture-token",scope:{type:"library"}})).toEqual({ok:true,text:"Reference found."});
});
it("prepares Antigravity's isolated home with only scoped MCP grants and a PreToolUse check",async()=>{
 const {agyDriver}=await import("../../../src/agent-server/drivers/agy");
 const {mkdtempSync,mkdirSync,rmSync,readFileSync}=await import("node:fs");
 const {join}=await import("node:path");const {tmpdir}=await import("node:os");
 const {vi}=await import("vitest");
 const dir=mkdtempSync(join(tmpdir(),"stash-agy-driver-test-"));const home=join(dir,"fake-home");
 mkdirSync(join(home,"Library","Keychains"),{recursive:true});vi.stubEnv("HOME",home);
 try{
  const run=await agyDriver.prepare({model:"gemini-4-neon-high",resume:null,system:"Fixed rules",prompt:"Synthetic request",workRoot:dir,conversationId:"fixture",allowed:new Set(["search_library"]),own:new Set(),stopped:()=>false,mcp:{command:process.execPath,args:["bridge.mjs"],env:{STASH_CONNECT_SETTINGS:"fixture-file"}}});
  const configDir=join(dir,"agy","fixture",".gemini","config");
  const cfg=JSON.parse(readFileSync(join(configDir,"config.json"),"utf8"));
  expect(cfg.userSettings.globalPermissionGrants.allow).toEqual(["mcp(stash/search_library)"]);
  expect(cfg.userSettings.globalPermissionGrants.deny).toContain("command(*)");
  expect(cfg.userSettings.globalPermissionGrants.deny).toContain("read_file(*)");
  expect(cfg.userSettings.enableTerminalSandbox).toBe(true);
  const hook=readFileSync(join(configDir,"stash-hook.mjs"),"utf8");
  expect(hook).toContain("mcp_stash_search_library");expect(hook).toContain('decision: "deny"');
  expect(run.launch.args).toContain("--sandbox");
  expect(run.launch.args).not.toContain("--dangerously-skip-permissions");
 }finally{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
});
