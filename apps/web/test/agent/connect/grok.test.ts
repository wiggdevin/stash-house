import { describe, expect, it, vi } from "vitest";
import { handleGrok, verifyGrokIsolation } from "../../../../../tools/agent-connect/grok";
import type { AgentToolName } from "@stash/schema";
import type { Sink } from "../../../src/agent-server/drivers/types";
const sink=()=>({init:vi.fn(),session:vi.fn(),delta:vi.fn(),text:vi.fn(),toolCall:vi.fn(),toolResult:vi.fn(),done:vi.fn(),error:vi.fn(),violation:vi.fn()} satisfies Sink);
const allowed=new Set<AgentToolName>(["search_library","get_item"]);
describe("Grok companion",()=>{
 it("accepts only a single active Stash MCP after disabling imported config",()=>{
  const isolated={mcpServers:[{name:"stash"},{name:"legacy",compatibilityStatus:"disabled"}],plugins:[{name:"old",enabled:false}],hooks:[{compatibilityStatus:"disabled"}],projectInstructions:[{compatibilityStatus:"disabled"}]};
  expect(()=>verifyGrokIsolation(isolated)).not.toThrow();
  expect(()=>verifyGrokIsolation({...isolated,mcpServers:[{name:"stash"},{name:"other"}]})).toThrow();
  expect(()=>verifyGrokIsolation({...isolated,plugins:[{name:"old",enabled:true}]})).toThrow();
  expect(()=>verifyGrokIsolation({...isolated,hooks:[{}]})).toThrow();
  expect(()=>verifyGrokIsolation({...isolated,projectInstructions:[{}]})).toThrow();
  expect(()=>verifyGrokIsolation({...isolated,plugins:[{name:"old"}]})).toThrow();
  expect(()=>verifyGrokIsolation({...isolated,mcpServers:undefined})).toThrow();
 });
 it("maps the real Grok discovery/use-tool stream to scoped tool events",()=>{
  const s=sink(), handle=handleGrok(allowed);
  handle({type:"available_commands",tools:[{name:"search_tool"},{name:"use_tool"}]},s);
  expect(s.init).not.toHaveBeenCalled();
  handle({type:"available_commands",tools:[{name:"search_tool"},{name:"use_tool"},{name:"stash__search_library"}]},s);
  handle({type:"tool_call",toolName:"search_tool",rawInput:{query:"stash search"},toolCallId:"discover"},s);
  handle({type:"tool_call",toolName:"use_tool",rawInput:{tool_name:"stash__search_library",tool_input:{q:"test"}},toolCallId:"call"},s);
  handle({type:"tool_call_update",toolCallId:"call",status:"completed"},s);
  handle({type:"text",data:"0"},s);handle({type:"end",stopReason:"end_turn"},s);
  expect(s.init).toHaveBeenCalledWith(["search_library"],null);
  expect(s.toolCall).toHaveBeenCalledWith("call","search_library",{q:"test"});
  expect(s.toolResult).toHaveBeenCalledWith("call",true,"");
  expect(s.done).toHaveBeenCalledWith("0");expect(s.violation).not.toHaveBeenCalled();
 });
 it("fails closed on unfamiliar MCP inventory and out-of-scope targets",()=>{
  const s=sink(),handle=handleGrok(allowed);
  handle({type:"available_commands",tools:[{name:"stash__search_library"},{name:"another__tool"}]},s);
  expect(s.violation).toHaveBeenCalled();expect(s.init).not.toHaveBeenCalled();
  const s2=sink(),h2=handleGrok(allowed);
  h2({type:"available_commands",tools:[{name:"stash__search_library"},{name:"use_tool"}]},s2);
  h2({type:"tool_call",toolName:"use_tool",rawInput:{tool_name:"stash__remove_nodes"},toolCallId:"call"},s2);
  expect(s2.violation).toHaveBeenCalled();expect(s2.toolCall).not.toHaveBeenCalled();
  const s3=sink(),h3=handleGrok(allowed);
  h3({type:"future_tool_event",toolCallId:"unknown"},s3);
  expect(s3.violation).toHaveBeenCalled();
 });
});

it("prepares a restricted local login and verifies imports are disabled before returning a Grok launch",async()=>{
 const {grokDriver}=await import("../../../../../tools/agent-connect/grok");
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync}=await import("node:fs");
 const {join}=await import("node:path");const {tmpdir}=await import("node:os");
 const dir=mkdtempSync(join(tmpdir(),"stash-grok-driver-test-"));
 const home=join(dir,"fake-home");mkdirSync(join(home,".grok"),{recursive:true});
 writeFileSync(join(home,".grok","auth.json"),"{}",{mode:0o600});
 const bin=join(dir,"fake-grok");
 writeFileSync(bin,`#!${process.execPath}
const fs=require("node:fs");
const cfg=fs.readFileSync(process.env.GROK_HOME+"/config.toml","utf8");
const disabled=cfg.includes('disabled = ["old-fixture"]');
console.log(JSON.stringify({mcpServers:[{name:"stash"}],plugins:[{name:"old-fixture",enabled:!disabled}],hooks:[],projectInstructions:[]}));
`,{mode:0o700});
 vi.stubEnv("HOME",home);vi.stubEnv("STASH_GROK_BIN",bin);
 const work=join(dir,"work-root");mkdirSync(work);
 try{
  const prepared=await grokDriver.prepare({model:"grok-4.7",resume:null,system:"Fixed rules",prompt:"Synthetic request",workRoot:work,conversationId:"fixture",allowed,own:new Set(),stopped:()=>false,mcp:{command:process.execPath,args:["bridge.mjs"],env:{STASH_CONNECT_SETTINGS:"fixture-file"}}});
  expect(prepared.launch.env.GROK_DISABLE_API_KEY_AUTH).toBe("1");
  expect(prepared.launch.env.GROK_HOME).toBe(join(work,"grok-home"));
  expect(prepared.launch.args).toContain("search_tool,use_tool");
  expect(prepared.launch.args).toContain("read-only");
  expect(prepared.launch.args).toContain("--no-subagents");
  expect(prepared.launch.args).toContain("--leader-socket");
  expect(prepared.launch.args).toContain("--deny");
  expect(prepared.launch.args).not.toContain("--always-approve");
  expect(prepared.launch.env.XAI_API_KEY).toBeUndefined();
  expect(prepared.launch.args).not.toContain("Synthetic request");
  const cfg=readFileSync(join(work,"grok-home","config.toml"),"utf8");
  expect(cfg).toContain('disabled = ["old-fixture"]');
  expect(cfg).toContain("mcps = false");
 }finally{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
});
