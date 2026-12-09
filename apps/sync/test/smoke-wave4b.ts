/** Isolated Google production rehearsal; fake CLI starts the actual MCP stdio server. */
import assert from "node:assert/strict";
import {spawn,type ChildProcess} from "node:child_process";
import {createServer,request} from "node:http";
import {existsSync,readFileSync,readdirSync,writeFileSync,unlinkSync} from "node:fs";
import {join,dirname} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {getIdentityStore,getStore,signInGoogle,readAuthSession,createInvitation,acceptInvitation,repoRoot} from "@stash/data";
import {HocuspocusProvider,HocuspocusProviderWebsocket} from "@hocuspocus/provider";
import {createCanvasDoc,listItemNodes} from "@stash/doc";
import WebSocket from "ws";

const root=repoRoot(),data=dirname(process.env.STASH_DB!);
assert.equal(process.env.STASH_AUTH_MODE,"google");
assert.equal(process.env.STASH_GEN_PROVIDER,"mock");
assert.equal(process.env.STASH_WEB_PORT,"5540");
assert.equal(process.env.STASH_SYNC_URL,"ws://127.0.0.1:5541");
assert.equal(process.env.STASH_SYNC_PORT,"5541");
assert(process.env.STASH_CLAUDE_BIN?.endsWith("/fake-claude/google-mcp.mjs"));
for(const name of ["STASH_DB","STASH_CANVAS_DB","STASH_STORE_MEDIA","STASH_DATA_HOME"])assert(process.env[name]?.startsWith(join(root,".tmp","data-smoke")+"/"));
const origin=process.env.STASH_PUBLIC_ORIGIN!,host=new URL(origin).host;
const identity=getIdentityStore();
const owner=signInGoogle(identity,"operator-fixture","owner@example.test","owner@example.test",null)!;
const user=readAuthSession(identity,owner)!;
const invitation=createInvitation(identity,user,"personal","member@example.test")!;
const member=signInGoogle(identity,"member-fixture","member@example.test","owner@example.test",null)!;
assert(acceptInvitation(identity,readAuthSession(identity,member)!,invitation.token));
getStore({workspaceId:"personal",userId:user.userId}).registerCanvas("fixture","Fixture canvas");
const children=new Set<ChildProcess>();
function start(cwd:string,args:string[]) {
  const c=spawn(process.execPath,args,{cwd,env:process.env,stdio:["ignore","ignore","ignore"]});
  children.add(c);c.on("exit",()=>children.delete(c));return c;
}
async function stop(c:ChildProcess){if(c.exitCode===null&&c.signalCode===null){const done=new Promise<void>(r=>c.once("exit",()=>r()));c.kill("SIGTERM");await done;}}
async function until(ok:()=>boolean,ms=15000){const t=Date.now();while(!ok()){if(Date.now()-t>ms)throw Error("smoke condition timed out");await delay(25);}}
type Reply={status:number;body:string};
function call(port:number,path:string,method:string,headers:Record<string,string>,body?:unknown):Promise<Reply>{
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const req=request({hostname:"127.0.0.1",port,path,method,headers:{...headers,...(payload?{"content-type":"application/json","content-length":String(Buffer.byteLength(payload))}:{})}},res=>{
      let text="";res.setEncoding("utf8");res.on("data",s=>text+=s);res.on("end",()=>resolve({status:res.statusCode!,body:text}));res.on("error",reject);
    });
    req.on("error",reject);req.setTimeout(30000,()=>req.destroy(Error("fixture request timed out")));req.end(payload);
  });
}
const browser=(path:string,token:string,method="GET",body?:unknown)=>call(5542,path,method,{cookie:"__Host-stash_session="+token,...(method==="GET"?{}:{origin})},body);
const gateway=createServer((req,res)=>{
  const upstream=request({hostname:"127.0.0.1",port:5540,path:req.url,method:req.method,headers:{...req.headers,host,"x-forwarded-host":host,"x-forwarded-port":"443","x-forwarded-proto":"https","x-forwarded-for":"127.0.0.1"}},r=>{res.writeHead(r.statusCode!,r.headers);r.pipe(res);});
  upstream.on("error",()=>{res.writeHead(502);res.end();});req.pipe(upstream);
});
const cleanups:(()=>void)[]=[];
function status(label:string,r:Reply,expected:number){console.log(label+": "+r.status);assert.equal(r.status,expected);}
try{
  start(join(root,"apps/web"),["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port","5540"]);
  let sync=start(join(root,"apps/sync"),["--import","tsx","src/index.ts"]);
  await new Promise<void>((r,j)=>{gateway.once("error",j);gateway.listen(5542,"127.0.0.1",r);});
  let ready=false;for(let i=0;i<100;i++){try{if((await browser("/api/w/personal/boards",owner)).status===200){ready=true;break;}}catch{}await delay(100);}assert(ready,"web readiness");
  console.log("private web listener 5540; gateway fixture 5542; private sync setting 5541");
  status("member chat",await browser("/api/w/personal/agent/chat",member,"POST",{}),403);
  const memberPage=await browser("/w/personal",member);
  status("member library page",memberPage,200);
  assert(!memberPage.body.includes('data-testid="agent-dock-toggle"'));console.log("member SSR has no library dock");
  const memberCanvas=await browser("/w/personal/canvas/fixture",member);
  status("member canvas page",memberCanvas,200);
  assert(!memberCanvas.body.includes('data-testid="agent-dock-toggle"'));console.log("member SSR has no canvas dock");
  for(const token of [owner,member]){
    for(const [path,method] of [["/generate","POST"],["/generate/estimate","POST"],["/generate/options","GET"],["/generate/missing","GET"]]){
      status("generation fence "+path,await browser("/api/w/personal"+path,token,method,method==="POST"?{}:undefined),403);
    }
  }
  const chatPromise=browser("/api/w/personal/agent/chat",owner,"POST",{scope:{type:"canvas",canvasId:"fixture"},context:{surface:"canvas",selectedNodeIds:[],itemIds:[]},message:"Place a reference"});
  let early:Reply|undefined;void chatPromise.then(r=>early=r);
  await until(()=>existsSync(join(data,"fake-ready"))||!!early);
  assert(existsSync(join(data,"fake-ready")),"real MCP did not complete its tools");
  console.log(readFileSync(join(data,"fake-ready"),"utf8"));
  const dir=join(data,"agent-run-credentials");
  const files=readdirSync(dir);assert.equal(files.length,1);
  const path=join(dir,files[0]!,"credential"),credential=readFileSync(path,"utf8");
  const run=identity.db.prepare("SELECT id FROM agent_runs WHERE ended_at IS NULL").get();assert(run);
  const headers={"x-stash-agent-run":String(run.id),"x-stash-agent-credential":credential};
  status("valid run read",await call(5540,"/api/boards","GET",headers),200);
  const grantReply=await call(5540,"/api/canvases/fixture/sync-grant","POST",headers);status("valid run grant",grantReply,200);
  const grant=JSON.parse(grantReply.body),doc=createCanvasDoc();let logicalClose=false;
  const peer=new HocuspocusProvider({url:"ws://127.0.0.1:5541",name:grant.documentName,token:grant.token,document:doc,onClose:({event})=>{if(event.reason==="Canvas authority ended")logicalClose=true;}});
  cleanups.push(()=>{peer.destroy();doc.destroy();});
  await until(()=>peer.isSynced);
  const placement=listItemNodes(doc).find(n=>n.itemId==="fixture-reference");
  assert(placement?.cache.cover==="/w/personal/media/library/sample.png","scoped cover missing");
  console.log("independent run peer joined sync :5541; placed local scoped cover");
  writeFileSync(join(data,"fake-release"),"finish");
  const chat=await chatPromise;status("operator chat",chat,200);
  assert(!chat.body.includes(credential));assert(chat.body.includes('"type":"done"'));assert(!chat.body.includes('"type":"error"'));
  assert(!existsSync(path));console.log("credential absent from stream; private file removed");
  await until(()=>logicalClose,6000);console.log("run logical connection closed by authority sweep");
  status("ended run REST",await call(5540,"/api/boards","GET",headers),403);
  peer.destroy();
  await stop(sync);sync=start(join(root,"apps/sync"),["--import","tsx","src/index.ts"]);
  const browserGrantReply=await browser("/api/w/personal/canvases/fixture/sync-grant",owner,"POST");status("browser reconnect grant",browserGrantReply,200);
  const browserGrant=JSON.parse(browserGrantReply.body),reopened=createCanvasDoc();
  class BrowserSocket extends WebSocket{constructor(url:string,protocols?:string|string[]){super(url,protocols,{headers:{host,origin}});}}
  const ws=new HocuspocusProviderWebsocket({url:"ws://127.0.0.1:5541",WebSocketPolyfill:BrowserSocket});
  const reconnect=new HocuspocusProvider({websocketProvider:ws,name:browserGrant.documentName,token:browserGrant.token,document:reopened});reconnect.attach();
  cleanups.push(()=>{reconnect.destroy();ws.destroy();reopened.destroy();});
  await until(()=>reconnect.isSynced);
  assert(listItemNodes(reopened).some(n=>n.itemId==="fixture-reference"&&n.cache.cover==="/w/personal/media/library/sample.png"));
  console.log("sync restarted; stored placement and local scoped cover reloaded");
  assert.equal(identity.db.prepare("SELECT count(*) n FROM generation_jobs").get()!.n,0);
  assert.equal(identity.db.prepare("SELECT count(*) n FROM generation_spend").get()!.n,0);
  assert.equal(readdirSync(dir).length,0);
  console.log("zero generation jobs/spend; credential directory empty; smoke passed");
}finally{
  for(const f of cleanups.reverse())f();
  gateway.closeAllConnections();gateway.close();
  for(const c of [...children])await stop(c);
  for(const name of ["fake-ready","fake-release"])if(existsSync(join(data,name)))unlinkSync(join(data,name));
  identity.db.close();
}
