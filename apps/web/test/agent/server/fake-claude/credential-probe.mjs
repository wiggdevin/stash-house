#!/usr/bin/env node
// Fake launch/resume/cancel/failure probe. Does not spawn a model or open a network socket.
import {readFileSync,statSync,writeFileSync,existsSync} from "node:fs";
import {dirname,join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
const args=process.argv.slice(2),settings=JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers.stash;
const path=settings.env.STASH_AGENT_CREDENTIAL_FILE,secret=readFileSync(path,"utf8"),root=dirname(dirname(dirname(path)));
const safe=statSync(path).mode%512===0o600&&statSync(dirname(path)).mode%512===0o700&&!args.some(a=>a.includes(secret))&&!Object.values(process.env).includes(secret);
if(!safe)process.exit(33);
const id="11111111-1111-4111-8111-111111111111";
const emit=e=>{const line=JSON.stringify(e);if(line.includes(secret))process.exit(34);console.log(line);};
emit({type:"system",subtype:"init",tools:["mcp__stash__search_library"],mcp_servers:[{name:"stash",status:"connected"}],session_id:id});
writeFileSync(join(root,"probe-ready"),JSON.stringify({private:true,resume:args.includes("--resume"),pid:process.pid}));
const deadline=Date.now()+8000;
while(!existsSync(join(root,"probe-finish"))&&Date.now()<deadline)await delay(20);
if(!existsSync(join(root,"probe-finish")))process.exit(35);
const action=readFileSync(join(root,"probe-finish"),"utf8");
emit(action==="failure"?{type:"result",subtype:"error",is_error:true,session_id:id}:{type:"result",subtype:"success",session_id:id,result:"Fixture done."});
