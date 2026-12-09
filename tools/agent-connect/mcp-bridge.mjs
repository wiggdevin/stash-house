// Local stdio adapter, used only by the approved companion run. Secrets are read from a mode-600 file.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const settings = JSON.parse(readFileSync(process.env.STASH_CONNECT_SETTINGS, "utf8"));
const endpoint = new URL("/api/agent/connect/mcp", settings.origin);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  try {
    message = JSON.parse(line);
    const res = await fetch(endpoint, {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(15000),
      headers:{"content-type":"application/json",accept:"application/json, text/event-stream",authorization:"Bearer "+settings.token},
      body:JSON.stringify(message),
    });
    if(res.status===202 || res.status===204)continue;
    if(!res.ok)throw Error("Stash House connection refused the request");
    const result=await res.json();
    process.stdout.write(JSON.stringify(result)+"\n");
  }catch {
    if(message && message.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:message.id,error:{code:-32000,message:"Stash House connection unavailable"}})+"\n");
  }
}
