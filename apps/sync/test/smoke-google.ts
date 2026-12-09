/** Isolated production-build smoke. No real sessions, account logins, or user data. */
import assert from "node:assert/strict";
import {spawn,type ChildProcess} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {createServer as httpsServer,request as httpsRequest} from "node:https";
import {request as httpRequest} from "node:http";
import {connect} from "node:net";
import {openSync,readFileSync,closeSync} from "node:fs";
import {dirname,join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {HocuspocusProvider,HocuspocusProviderWebsocket} from "@hocuspocus/provider";
import WebSocket from "ws";
import {createDecoder,readVarString,readVarUint} from "lib0/decoding";
import {getIdentityStore,Store,AgentStore,mintSyncGrant,repoRoot} from "@stash/data";
import {createCanvasDoc} from "@stash/doc";

const root=repoRoot(),data=dirname(process.env.STASH_DB!);
assert.equal(process.env.STASH_AUTH_MODE,"google");
for(const key of ["STASH_DB","STASH_CANVAS_DB","STASH_STORE_MEDIA"])assert(process.env[key]?.startsWith(join(root,".tmp","google-smoke")+"/"));
assert(!process.env.STASH_SYNC_URL);
assert.equal(process.env.NEXT_PUBLIC_STASH_SYNC_URL,"wss://127.0.0.1:5542");
const origin="https://127.0.0.1:5542";
assert.equal(process.env.STASH_PUBLIC_ORIGIN,origin);
const cert=readFileSync(join(data,"cert.pem")),key=readFileSync(join(data,"key.pem"));
const identity=getIdentityStore(), now=Date.now();
const sessions=new Map<string,string>();
for(const user of ["A","B"]){
  const token=randomBytes(32).toString("base64url");sessions.set(user,token);
  identity.db.prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(user,now);
  identity.db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,NULL)").run("smoke-"+user,user,user+"@example.test",createHash("sha256").update(token).digest("hex"),now,now,now+3600000);
}
for(const w of ["W1","W2"]){
  identity.db.prepare("INSERT INTO workspaces VALUES (?,?,?)").run(w,w,now);
  identity.db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?,?)").run(w,"B",now,now);
  new Store({workspaceId:w,userId:"B"},identity.db).registerCanvas(w==="W1"?"A1":"B1","Fixture");
}
identity.db.prepare("INSERT INTO workspace_members VALUES ('W1','A','member','active',?,?)").run(now,now);
identity.db.close();

const children:ChildProcess[]=[],cleanups:(()=>void|Promise<void>)[]=[];
function child(label:string,cwd:string,args:string[],extra:Record<string,string>={}){
  const fd=openSync(join(data,label+".log"),"w");
  const p=spawn(process.execPath,args,{cwd,env:{...process.env,...extra},stdio:["ignore",fd,fd]});
  closeSync(fd);children.push(p);return p;
}
function call(path:string,user:string|null,method="GET",body?:unknown,extra:Record<string,string>={}):Promise<{status:number;body:string;headers:import("node:http").IncomingHttpHeaders}>{
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const r=httpsRequest(origin+path,{ca:cert,method,headers:{...(user?{cookie:"__Host-stash_session="+sessions.get(user)}:{}),...(method==="POST"?{origin}:{}),...(payload?{"content-type":"application/json","content-length":String(Buffer.byteLength(payload))}:{}),...extra}},res=>{
      const chunks:Buffer[]=[];res.on("data",c=>chunks.push(c));res.on("end",()=>resolve({status:res.statusCode!,body:Buffer.concat(chunks).toString(),headers:res.headers}));
    });r.on("error",reject);r.end(payload);
  });
}
const proxy=httpsServer({key,cert},(req,res)=>{
  const upstream=httpRequest({host:"127.0.0.1",port:5540,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode!,r.headers);r.pipe(res);});
  upstream.on("error",()=>{res.writeHead(502);res.end();});req.pipe(upstream);
});
proxy.on("upgrade",(req,socket,head)=>{
  const dst=connect(5541,"127.0.0.1",()=>{
    const headers:string[]=[];
    for(let i=0;i<req.rawHeaders.length;i+=2)headers.push(req.rawHeaders[i]+": "+req.rawHeaders[i+1]);
    dst.write(req.method+" "+req.url+" HTTP/1.1\r\n"+headers.join("\r\n")+"\r\n\r\n");
    if(head.length)dst.write(head);
    socket.pipe(dst).pipe(socket);
  });
  dst.on("error",()=>socket.destroy());socket.on("error",()=>dst.destroy());socket.on("close",()=>dst.destroy());
});
async function until(ok:()=>boolean,ms=5000){
  const t=Date.now();while(!ok()){if(Date.now()-t>ms)throw new Error("smoke condition timed out");await new Promise(r=>setTimeout(r,20));}
}
const status=(label:string,r:{status:number},expected:number)=>{console.log(label+": "+r.status);assert.equal(r.status,expected);};
class BrowserSocket extends WebSocket{
  constructor(url:string,protocols?:string|string[]){super(url,protocols,{ca:cert,headers:{origin}});}
}
try{
  child("web",join(root,"apps/web"),["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port","5540"]);
  child("sync",join(root,"apps/sync"),["--import","tsx","src/index.ts"],{STASH_SYNC_PORT:"5541"});
  await new Promise<void>((resolve,reject)=>{proxy.once("error",reject);proxy.listen(5542,"127.0.0.1",resolve);});
  let ready=false;
  for(let i=0;i<100;i++){try{if((await call("/api/w/W1/canvases","A")).status===200){ready=true;break;}}catch{/* starting */}await new Promise(r=>setTimeout(r,100));}
  assert(ready,"built web did not start");
  status("Scoped canvas page",await call("/w/W1/canvas/A1","A"),200);
  const grantResponse=await call("/api/w/W1/canvases/A1/sync-grant","A","POST");
  status("A grant for A1",grantResponse,200);
  assert(String(grantResponse.headers["cache-control"]).includes("no-store"));
  const grant=JSON.parse(grantResponse.body) as {token:string;documentName:string};
  status("A grant for B1",await call("/api/w/W2/canvases/B1/sync-grant","A","POST"),403);
  const doc=createCanvasDoc(),ws=new HocuspocusProviderWebsocket({url:"wss://127.0.0.1:5542",WebSocketPolyfill:BrowserSocket});
  let closed=0;
  const p=new HocuspocusProvider({name:grant.documentName,token:grant.token,document:doc,websocketProvider:ws,onClose:({event})=>{if(event.reason==="Canvas authority ended"&&!closed)closed=Date.now();}});
  p.attach();cleanups.push(()=>{p.destroy();ws.destroy();doc.destroy();});
  await until(()=>p.isSynced);
  doc.getMap("meta").set("title","A edited");
  p.setAwarenessField("user",{name:"A"});
  await until(()=>!p.hasUnsyncedChanges);
  console.log("A edit on canonical WSS: acknowledged");
  const raw=new WebSocket("wss://127.0.0.1:5542",{ca:cert,headers:{origin}});
  cleanups.push(()=>raw.close());let dataFrames=0;
  raw.on("message",value=>{try{const d=createDecoder(new Uint8Array(value as Buffer));readVarString(d);if([0,1,4].includes(readVarUint(d)))dataFrames++;}catch{/* control */}});
  await until(()=>raw.readyState===WebSocket.OPEN);
  p.setAwarenessField("user",{name:"A presence changed"});
  await new Promise(r=>setTimeout(r,200));
  assert.equal(dataFrames,0);console.log("Raw no-auth socket document/awareness frames: "+dataFrames);
  let deniedFrames=0,denied=false;
  class DeniedSocket extends BrowserSocket{
    constructor(url:string,protocols?:string|string[]){
      super(url,protocols);
      this.on("message",value=>{
        try{const d=createDecoder(new Uint8Array(value as Buffer));readVarString(d);if([0,1,4].includes(readVarUint(d)))deniedFrames++;}
        catch{/* control */}
      });
    }
  }
  const deniedDoc=createCanvasDoc(),deniedWs=new HocuspocusProviderWebsocket({url:"wss://127.0.0.1:5542",WebSocketPolyfill:DeniedSocket});
  const refused=new HocuspocusProvider({name:grant.documentName,token:"",document:deniedDoc,websocketProvider:deniedWs,onAuthenticationFailed:()=>{denied=true;}});
  refused.attach();
  cleanups.push(()=>{refused.destroy();deniedWs.destroy();deniedDoc.destroy();});
  await until(()=>denied);
  assert.equal(deniedFrames,0);
  console.log("Raw frames for A1 empty-token auth: 0 document/awareness; control denied");
  const jobDb=new DatabaseSync(process.env.STASH_DB!);
  let job:ReturnType<typeof mintSyncGrant>;
  try{
    jobDb.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=200;");
    const jobId="g_"+"1".repeat(32),time=new Date().toISOString();
    new AgentStore(new Store({workspaceId:"W1",userId:"B"},jobDb)).putJob({
      id:jobId,status:"in_progress",mode:"generate",provider:"mock",model:"fixture",
      prompt:"synthetic fixture",sources:[],credits:0,itemId:"u_"+"2".repeat(32),canvasId:"A1",nodeId:null,
      requestedBy:"user",errorCode:null,createdAt:time,updatedAt:time,
    });
    job=mintSyncGrant({db:jobDb},{workspaceId:"W1",userId:"B",canvasId:"A1",sessionId:null,purpose:"job",jobId},"google");
    assert(job);
  }finally{jobDb.close();}
  const internalDoc=createCanvasDoc(),internal=new HocuspocusProvider({url:"ws://127.0.0.1:5541",name:grant.documentName,token:job.token,document:internalDoc});
  cleanups.push(()=>{internal.destroy();internalDoc.destroy();});
  await until(()=>internal.isSynced);
  assert.equal(internalDoc.getMap("meta").get("title"),"A edited");console.log("Actual Node job peer (no Origin) read acknowledged state");
  const before=Date.now(),csrf=createHash("sha256").update("stash:csrf:").update(sessions.get("B")!).digest("base64url");
  status("B removal request",await call("/api/auth/memberships/remove","B","POST",{workspaceId:"W1",userId:"A"},{"x-stash-csrf":csrf}),200);
  await until(()=>closed>0);
  assert(closed-before<5000);console.log("A logical close elapsed ms: "+(closed-before));
  internalDoc.getMap("meta").set("after","B survived");await until(()=>!internal.hasUnsyncedChanges);
  const persisted=new DatabaseSync(process.env.STASH_DB!,{readOnly:true});
  try{
    const hash=createHash("sha256").update(grant.token).digest("hex");
    assert(persisted.prepare("SELECT 1 FROM sync_grants WHERE token_hash=? AND revoked_at IS NOT NULL").get(hash));
    assert(!persisted.prepare("SELECT 1 FROM sync_grants WHERE token_hash=?").get(grant.token));
  }finally{persisted.close();}
  assert(!readFileSync(join(data,"web.log"),"utf8").includes(grant.token));
  console.log("Grant digest only; raw grant absent from built web log");
}finally{
  while(cleanups.length){try{await cleanups.pop()!();}catch{/* best effort */}}
  await new Promise<void>(r=>proxy.close(()=>r()));
  for(const p of children){if(p.exitCode===null)p.kill("SIGTERM");}
  await Promise.all(children.map(p=>p.exitCode!==null?Promise.resolve():new Promise<void>(r=>p.once("exit",()=>r()))));
  console.log("Stopped own web/sync PIDs: "+children.map(p=>p.pid).join(", "));
}
