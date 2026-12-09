#!/usr/bin/env node
// Protocol-faithful fixture CLI. It calls the real MCP child and never prints credentials or argv.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {dirname,join} from "node:path";
import {readFileSync,statSync,writeFileSync,existsSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
const args=process.argv.slice(2),settings=JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers.stash;
const file=settings.env.STASH_AGENT_CREDENTIAL_FILE;
const proof=readFileSync(file,"utf8");
if(!file||statSync(file).mode%512!==0o600||statSync(dirname(file)).mode%512!==0o700||args.some(a=>a.includes(proof))||JSON.stringify(settings).includes(proof)||Object.values(process.env).includes(proof))process.exit(21);
const root=dirname(dirname(dirname(file)));
const child=spawn(settings.command,settings.args,{env:settings.env,stdio:["pipe","pipe","ignore"]});
const pending=new Map();let rpcId=0;
const rl=createInterface({input:child.stdout});
rl.on("line",line=>{
  const parsed=JSON.parse(line),resolve=pending.get(parsed.id);
  if(resolve){pending.delete(parsed.id);resolve(parsed);}
});
const send=(method,params)=>new Promise((resolve,reject)=>{
  const id=++rpcId;
  const timeout=setTimeout(()=>reject(Error("fixture MCP timed out")),10000);
  pending.set(id,res=>{clearTimeout(timeout);resolve(res);});
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
});
const event=value=>{if(JSON.stringify(value).includes(proof))process.exit(22);console.log(JSON.stringify(value));};
const session="11111111-1111-4111-8111-111111111111";
try{
  const init=await send("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"fixture",version:"1"}});
  if(!init.result)throw Error("MCP initialization refused");
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
  const list=await send("tools/list",{});
  const tools=list.result.tools.map(t=>t.name);
  event({type:"system",subtype:"init",tools:tools.map(t=>"mcp__stash__"+t),mcp_servers:[{name:"stash",status:"connected"}],session_id:session});
  async function call(name,input){
    const id="fixture-"+rpcId;
    event({type:"assistant",message:{content:[{type:"tool_use",id,name:"mcp__stash__"+name,input}]}});
    const result=await send("tools/call",{name,arguments:input});
    if(!result.result||result.result.isError)throw Error("MCP call refused: "+name);
    const text=result.result.content.find(c=>c.type==="text").text;
    event({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:text}]}});
    return JSON.parse(text.slice(text.indexOf("\n")+1));
  }
  await call("get_canvas",{});
  const found=await call("search_library",{q:"fixture"});
  if(!found.items.some(i=>i.id==="fixture-reference"))throw Error("library fixture not found");
  const placed=await call("place_item",{itemId:"fixture-reference"});
  if(!placed.nodeId)throw Error("placement missing");
  const denied=await send("tools/call",{name:"estimate_generation",arguments:{prompt:"fixture"}});
  if(!denied.error&&!denied.result?.isError)throw Error("generation tool advertised");
  writeFileSync(join(root,"fake-ready"),"real MCP read and place; forbidden tool refused; private handoff confirmed");
  const deadline=Date.now()+15000;
  while(!existsSync(join(root,"fake-release"))&&Date.now()<deadline)await delay(25);
  if(!existsSync(join(root,"fake-release")))throw Error("fixture release timed out");
  event({type:"result",subtype:"success",session_id:session,result:"Placed the fixture."});
} catch {
  event({type:"result",subtype:"error",is_error:true,session_id:session});
  process.exitCode=1;
} finally {
  child.stdin.end();
  child.kill("SIGTERM");
  rl.close();
}
