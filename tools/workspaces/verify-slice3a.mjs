/** Built-router acceptance on isolated fixtures. Run only with the slice 3a synthetic Google env and port 5540. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { chromium } from "../../packages/maker/node_modules/playwright-core/index.mjs";
const origin = "https://scope.fixture.test", issuer = "http://127.0.0.1:5542";
assert.equal(process.env.STASH_AUTH_MODE,"google");
assert.equal(process.env.STASH_PUBLIC_ORIGIN,origin);
for (const k of ["STASH_DB","STASH_CANVAS_DB","STASH_STORE_MEDIA"]) assert(process.env[k]?.includes("/.tmp/data-slice3a/"));
const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
const encode=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
let flow;
const oidc=createServer(async (req,res)=>{
  res.setHeader("content-type","application/json");
  if(req.url==="/jwks") return res.end(JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),kid:"fixture",alg:"RS256",use:"sig"}]}));
  if(req.url!=="/token"||req.method!=="POST"){res.statusCode=404;return res.end("{}");}
  let body="";for await(const c of req) body+=c;
  assert.equal(createHash("sha256").update(new URLSearchParams(body).get("code_verifier")).digest("base64url"),flow.searchParams.get("code_challenge"));
  const now=Math.floor(Date.now()/1000);
  const payload=encode({iss:issuer,aud:"fixture",sub:"built-owner",email:"owner@example.test",email_verified:true,iat:now,exp:now+300,nonce:flow.searchParams.get("nonce")});
  const unsigned=encode({alg:"RS256",kid:"fixture"})+"."+payload;
  res.end(JSON.stringify({id_token:unsigned+"."+sign("RSA-SHA256",Buffer.from(unsigned),privateKey).toString("base64url")}));
});
await new Promise((ok,fail)=>{oidc.once("error",fail);oidc.listen(5542,"127.0.0.1",ok)});
const child=spawn(process.execPath,["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port","5540"],{cwd:"apps/web",stdio:["ignore","inherit","inherit"]});
function call(path,{method="GET",cookie,headers={},body}={}) {
  return new Promise((ok,fail)=>{
    const req=request({host:"127.0.0.1",port:5540,path,method,headers:{host:new URL(origin).host,...(cookie?{cookie}:{}),...headers}},res=>{
      const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>ok({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks),body:Buffer.concat(chunks).toString("utf8")}));
    });req.on("error",fail);req.end(body);
  });
}
const status=(label,result,expected)=>{console.log(label+": "+result.status);assert.equal(result.status,expected);};
const cookieOf=(result,name)=>result.headers["set-cookie"]?.find(c=>c.startsWith(name+"="))?.split(";")[0];
const json={origin,"content-type":"application/json"};
try{
  for(let i=0;i<150;i++){try{await call("/auth/sign-in");break}catch{if(i===149)throw Error("server not ready");await new Promise(ok=>setTimeout(ok,100));}}
  status("anonymous page",await call("/"),303);
  status("anonymous API",await call("/api/w/personal/boards"),401);
  const start=await call("/api/auth/google/start");status("anonymous auth start",start,303);
  flow=new URL(start.headers.location);assert.equal(flow.origin,issuer);
  const callback=await call("/api/auth/google/callback?code=fixture&state="+encodeURIComponent(flow.searchParams.get("state")),{cookie:cookieOf(start,"__Host-stash_google_flow")});
  status("fake OIDC callback",callback,303);
  const cookie=cookieOf(callback,"__Host-stash_session");assert(cookie);
  status("unprefixed API",await call("/api/boards",{cookie}),403);
  status("legacy page redirect",await call("/boards",{cookie}),303);
  status("scoped auth path denied",await call("/api/w/personal/auth/memberships",{cookie}),403);
  status("unrecognized auth path denied",await call("/api/auth/unknown",{cookie}),403);
  const create=await call("/api/w/personal/boards",{cookie,method:"POST",headers:json,body:JSON.stringify({title:"Built sentinel"})});
  status("scoped create",create,201);
  const id=JSON.parse(create.body).board.id;
  const fixtureDb=new DatabaseSync(process.env.STASH_DB);
  try {
    const operator=fixtureDb.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner'").get().user_id;
    fixtureDb.prepare("INSERT OR IGNORE INTO workspaces VALUES ('fixture-team','Fixture team',0)").run();
    fixtureDb.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('fixture-team',?,'owner',0,0)").run(operator);
  }finally{fixtureDb.close();}
  const team=await call("/api/w/fixture-team/boards",{cookie,method:"POST",headers:json,body:JSON.stringify({title:"Team sentinel"})});
  status("second workspace create",team,201);
  const read=await call("/api/w/personal/boards/"+id,{cookie,headers:{"x-stash-workspace":"fixture-team"}});
  status("validated scope overrides inbound client scope",read,200);
  assert(!read.headers["x-stash-workspace"]);assert.equal(read.headers["cache-control"],"private, no-store");
  assert.equal(JSON.parse(read.body).board.title,"Built sentinel");
  const foreign=await call("/api/w/fixture-team/boards/"+id,{cookie});
  const missing=await call("/api/w/fixture-team/boards/missing",{cookie});
  status("foreign workspace board",foreign,404);status("missing workspace board",missing,404);
  assert.equal(foreign.body,missing.body);
  const page=await call("/w/personal/b/"+id,{cookie});
  status("scoped HTML and metadata",page,200);assert(page.body.includes("Built sentinel"));console.log("metadata title present: "+(/<title>Built sentinel/.test(page.body)));
  console.log("HTML cache-control: "+page.headers["cache-control"]);assert.equal(page.headers["cache-control"],"private, no-store");
  let rsc=await call("/w/personal/b/"+id,{cookie,headers:{rsc:"1"}});
  if(rsc.status===307 && rsc.headers.location){
    const redirect=new URL(rsc.headers.location,origin);
    assert.equal(redirect.pathname,"/w/personal/b/"+id);
    rsc=await call(redirect.pathname+redirect.search,{cookie,headers:{rsc:"1"}});
  }
  status("RSC",rsc,200);assert(rsc.body.includes("Built sentinel"));assert.match(rsc.headers["content-type"],/text\/x-component/);
  console.log("RSC cache-control: "+rsc.headers["cache-control"]);
  status("action-shaped data POST without origin",await call("/api/w/personal/boards",{cookie,method:"POST",headers:{"next-action":"fixture","content-type":"application/json"},body:"{}"}),403);
  for(const path of ["logout","memberships/leave","memberships/remove","invitations","invitations/revoke","invitations/accept"]){
    status("action-shaped auth POST "+path,await call("/api/auth/"+path,{cookie,method:"POST",headers:{...json,"next-action":"fixture"},body:"{}"}),403);
  }
  for(const path of ["google/start","google/callback","memberships"]){
    status("action-shaped POST to GET auth "+path,await call("/api/auth/"+path,{cookie,method:"POST",headers:{...json,"next-action":"fixture"},body:"{}"}),405);
  }
  status("invalid multipart upload",await call("/api/w/personal/uploads",{cookie,method:"POST",headers:json,body:"{}"}),400);
  status("missing store media",await call("/w/personal/media/store/fixture",{cookie}),404);
  status("fenced canvas",await call("/w/personal/canvas/fixture",{cookie}),403);
  const item=await call("/api/w/personal/items",{cookie,method:"POST",headers:json,body:JSON.stringify({kind:"prompt",title:"Built modal fixture",payload:{text:"Synthetic fixture"}})});
  status("modal fixture create",item,201);
  const itemId=JSON.parse(item.body).item.id;
  const browser=await chromium.launch({headless:true,chromiumSandbox:true,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR}});
  try {
    const context=await browser.newContext();
    const page=await context.newPage();
    const local="http://127.0.0.1:5540";
    const flight=[];
    page.on("pageerror",e=>console.log("browser page error:",e.name));
    await page.route("**/*",async route=>{
      const req=route.request(), url=new URL(req.url());
      if(url.origin!==local){await route.abort();return;}
      const headers=await req.allHeaders();
      delete headers["accept-encoding"];delete headers["host"];delete headers["cookie"];
      if(headers.rsc)flight.push(url.pathname);
      const result=await call(url.pathname+url.search,{cookie,method:req.method(),headers,body:req.postDataBuffer()??undefined});
      const replyHeaders=Object.fromEntries(Object.entries(result.headers).filter(([k,v])=>typeof v==="string"&&!["transfer-encoding","connection","content-length"].includes(k)));
      await route.fulfill({status:result.status,headers:replyHeaders,body:result.bytes});
    });
    await page.goto(local+"/w/personal",{waitUntil:"domcontentloaded"});
    const href="/w/personal/i/"+itemId;
    const link=page.locator('a[href="'+href+'"]').first();
    await link.waitFor({timeout:10000});
    await link.click();
    await page.locator('[data-testid="item-modal"]').waitFor({timeout:10000});
    assert.equal(new URL(page.url()).pathname,href);
    assert(flight.some(p=>p===href));
    console.log("built browser RSC navigation: 200; intercepted item modal visible");
  }finally{await browser.close();}
  console.log("built HTTP and browser probes passed");
}finally{
  if(child.pid)child.kill("SIGTERM");
  await new Promise(ok=>oidc.close(ok));
  if(child.exitCode===null) await new Promise(ok=>child.once("exit",ok));
}
