// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { routePolicies, pagePolicies, pathPolicy } from "@/lib/auth/route-policy";
import { openPlaceProblem, readRemoteOpen } from "@stash/schema";
import { enforcePolicy } from "@/lib/auth/route-boundary";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { rejectForeignCaller } from "@/library/server/http";
import { ownOrigin } from "@/library/server/export/errors";
import { serverSyncUrl } from "@/agent-server/canvas-peer";
import { POST as createBoard } from "@/app/api/boards/route";
import { POST as grant } from "@/app/api/canvases/[canvasId]/sync-grant/route";
import { POST as pairStart } from "@/app/api/ext/pair/start/route";
import { POST as pairPoll } from "@/app/api/ext/pair/poll/route";
import { POST as pairDecide } from "@/app/api/ext/pair/decide/route";
import { GET as byoa } from "@/app/api/agent/connect/route";
import { GET as googleStart } from "@/app/api/auth/google/start/route";
import { DEFAULT_EXT_ID } from "@/ext-server/guard";
import { GET as saverMe } from "@/app/api/ext/me/route";
import { createHash } from "node:crypto";
import { fixtureScope } from "../fixture-store";
import { POST as chat } from "@/app/api/agent/chat/route";
import { POST as generate } from "@/app/api/generate/route";
import { POST as estimate } from "@/app/api/generate/estimate/route";
import { settleJobs } from "@/agent-server/state";
import { runBody } from "@/agent-ui/run-body";

const host = "team-host.example:5692", origin = "https://" + host;
const privateOrigin = "http://127.0.0.1:5694";
const runner = vi.hoisted(() => vi.fn(async function* (..._args: unknown[]) { yield { type: "text", text: "fixture" }; }));
vi.mock("@/agent-server/runner", async importOriginal => ({ ...await importOriginal<object>(), runChat: runner }));
beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin);
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "team-host.example:5693");
  vi.stubEnv("STASH_WEB_PORT", "5694");
  vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:9");
});
afterEach(() => vi.unstubAllEnvs());
function req(path: string, method = "GET", headers: Record<string,string> = {}, body?: unknown) {
  // Request URL reflects the loopback upstream; Host and Origin are the boundary.
  return new NextRequest(privateOrigin + path, {method, headers: {host, origin, "sec-fetch-site":"same-origin", "content-type":"application/json", ...headers}, ...(body===undefined?{}:{body:JSON.stringify(body)})});
}
it("configured origin admits the page, guarded read, and real owner write", async () => {
  expect(proxy(req("/")).status).toBe(200);
  expect(rejectForeignCaller(req("/api/items"))).toBeNull();
  expect(requestStoreScope(req("/")).role).toBe("owner");
  const written = await createBoard(req("/api/boards","POST",{}, {title:"Remote board"}));
  expect(written.status).toBe(201);
  expect(requestStoreScope(req("/api/items"))).toEqual(requestStoreScope(req("/api/items","GET",{host:"127.0.0.1:5694",origin:privateOrigin})));
});
it("allows a normal browser same-origin GET fetch without Origin",()=>{
  const r=req("/api/items");r.headers.delete("origin");
  expect(proxy(r).status).toBe(200);
  expect(rejectForeignCaller(r)).toBeNull();
  r.headers.set("sec-fetch-site","cross-site");
  expect(proxy(r).status).toBe(403);
});
it("unset config refuses remote hosts at proxy, guard and scope",()=>{
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",undefined);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
  const concrete = (p:string) => p.replace(/\[\[?[^\]]+\]\]?/g,"fixture");
  for (const path of Object.keys(pagePolicies)) expect(proxy(req(concrete(path))).status,path).toBe(403);
  for (const [path,methods] of Object.entries(routePolicies)) {
    for (const method of Object.keys(methods)) expect(proxy(req(concrete(path),method)).status,path+" "+method).toBe(403);
  }
  expect(rejectForeignCaller(req("/api/items"))?.status).toBe(403);
  expect(()=>requestStoreScope(req("/"))).toThrow(/forbidden/);
});
it.each(["http://team-host.example","https://team-host.example/path","https://*.example","https://127.0.0.1","https://127.1","https://127.0.0.2","https://[::1]","https://localhost","https://a.localhost","https://team-host.example/","https://team-host.example?x=1"])("rejects invalid startup origin %s", value=>{
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", value);expect(()=>readAuthConfig()).toThrow(/STASH_OPEN_REMOTE_ORIGIN/);
});
it.each(["http://team-host.example","team-host.example/path","*.example","localhost:5693","127.0.0.1:5693","[::1]:5693","team-host.example:0","team-host.example:65536"])("rejects invalid startup sync host %s",value=>{
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",value);expect(()=>readAuthConfig()).toThrow(/STASH_OPEN_REMOTE_SYNC_HOST/);
});
it("rejects both remote settings in Google mode before reading Google credentials",()=>{
  vi.stubEnv("STASH_AUTH_MODE","google");
  expect(()=>readAuthConfig()).toThrow(/STASH_OPEN_REMOTE.*open/);
});
it.each<Record<string,string>>([{origin:"https://foreign.example"},{host:"foreign.example"},{ "sec-fetch-site":"cross-site" },{"sec-fetch-site":"same-site"}])("rejects a write with invalid place %j",async headers=>{
  const r=req("/api/boards","POST",headers,{title:"Denied"});
  expect(proxy(r).status).toBe(403);
  expect((await createBoard(r)).status).toBe(403);
});
it("rejects a remote write without Origin",async()=>{
  const r=req("/api/boards","POST",{}, {title:"Denied"});
  r.headers.delete("origin");
  expect(proxy(r).status).toBe(403);
  expect((await createBoard(r)).status).toBe(403);
});
it("issues a remote HTTPS canvas grant with the document-specific authority", async()=>{
  fixtureScope("remote");
  const r=req("/api/canvases/remote/sync-grant","POST");
  const ctx={params:Promise.resolve({canvasId:"remote"})};
  expect((await grant(r,ctx)).status).toBe(200);
  for (const h of ["origin","host"]) {
    const bad=req("/api/canvases/remote/sync-grant","POST");bad.headers.delete(h);
    expect((await grant(bad,ctx)).status).toBe(403);
  }
});
it("keeps BYOA, Google and non-chat operator routes closed on the configured remote host even if BYOA is enabled",async()=>{
  vi.stubEnv("STASH_ENABLE_BYOA","1");
  for(const path of ["/connect-agents","/api/agent/connect","/api/auth/google/start","/auth/account","/api/agent/view","/api/inspo/components","/api/web-references/search"]){
    expect(proxy(req(path)).status,path).toBe(403);
  }
  expect(byoa(req("/api/agent/connect")).status).toBe(403);
  expect((await googleStart(req("/api/auth/google/start"))).status).toBe(404);
});
it("chat uses configured private callback origin despite remote request URL",async()=>{
  const r=new NextRequest(origin+"/api/agent/chat",{method:"POST",headers:{host,origin,"sec-fetch-site":"same-origin","content-type":"application/json"},body:JSON.stringify({scope:{type:"library"},message:"hello",context:{surface:"library"}})});
  const response=await chat(r);
  expect(response.status).toBe(200);
  await response.text();
  expect(runner.mock.calls.at(-1)?.[2]).toMatchObject({apiBase:privateOrigin});
});
it("export origin for rendering is configured loopback, not remote request URL",()=>{
  const r=new Request(origin+"/api/makes/fixture/export",{headers:{host,origin}});
  expect(ownOrigin(r)).toBe(privateOrigin);
});
it("remote Saver pairing preserves approval origin and verifier/approval separation",async()=>{
  const verifier="x".repeat(43), challenge=createHash("sha256").update(verifier).digest("base64url");
  const extHeaders={origin:"chrome-extension://"+DEFAULT_EXT_ID,"sec-fetch-site":"none"};
  const start=req("/api/ext/pair/start","POST",extHeaders,{clientName:"Saver",browser:"chrome",challenge});
  const missing=req("/api/ext/pair/start","POST",extHeaders,{clientName:"Saver",browser:"chrome",challenge});
  missing.headers.delete("origin");
  expect((await pairStart(missing)).status).toBe(403);
  for (const h of [{origin:"chrome-extension://"+"a".repeat(32)}, {cookie:"fixture=value"}, {"sec-fetch-site":"cross-site"}]) {
    expect((await pairStart(req("/api/ext/pair/start","POST",{...extHeaders,...h} as Record<string,string>,{clientName:"Saver",browser:"chrome",challenge}))).status).toBe(403);
  }
  expect(proxy(start).status).toBe(200);
  const response=await pairStart(start);
  expect(response.status).toBe(201);
  const {pairId,approveUrl}=await response.json();
  expect(approveUrl).toBe(origin+"/connect-extension");
  const poll=(v:string)=>pairPoll(req("/api/ext/pair/poll","POST",extHeaders,{pairId,verifier:v}));
  expect((await poll(verifier)).status).toBe(202);
  expect((await poll("z".repeat(43))).status).toBe(403);
  expect((await pairDecide(req("/api/ext/pair/decide","POST",extHeaders,{pairId,approve:true}))).status).toBe(403);
  expect((await pairDecide(req("/api/ext/pair/decide","POST",{}, {pairId,approve:true}))).status).toBe(200);
  const collected=await poll(verifier);
  expect(collected.status).toBe(200);
  const {token}=await collected.json();
  const getMe=req("/api/ext/me","GET",{"sec-fetch-site":"none",authorization:"Bearer "+token});
  getMe.headers.delete("origin");
  expect((await saverMe(getMe)).status).toBe(200);
  getMe.headers.set("cookie","fixture=value");
  expect((await saverMe(getMe)).status).toBe(403);
  expect((await poll(verifier)).status).toBe(410);
});
it("one cap is shared across the local and remote generation clients",async()=>{
  vi.stubEnv("STASH_GEN_DAILY_CAP","2");
  vi.stubEnv("STASH_MOCK_GEN_CREDITS","1");
  const local={host:"127.0.0.1:5694",origin:privateOrigin};
  const input={mode:"generate" as const,prompt:"synthetic test image",sources:[]};
  const e=await estimate(req("/api/generate/estimate","POST",local,input));
  expect(e.status).toBe(200);
  const body=runBody(input,(await e.json()).estimate);
  expect((await generate(req("/api/generate","POST",local,body))).status).toBe(202);
  await settleJobs();
  const remoteEstimate=await estimate(req("/api/generate/estimate","POST",{},input));
  expect(remoteEstimate.status).toBe(200);
  const remotePrice=(await remoteEstimate.json()).estimate;
  expect(remotePrice.spentToday).toBe(1);
  // One approval key starts one job (W1-B1): each run takes its own estimate.
  expect((await generate(req("/api/generate","POST",{},runBody(input,remotePrice)))).status).toBe(202);
  await settleJobs();
  const last=await estimate(req("/api/generate/estimate","POST",local,input));
  const blocked=await generate(req("/api/generate","POST",local,runBody(input,(await last.json()).estimate)));
  expect(blocked.status).toBe(402);
  expect((await blocked.json()).code).toBe("cap_exceeded");
});

it("server-to-sync uses only the explicit private URL, never the public WSS address",()=>{
  const settings={STASH_AUTH_MODE:"open",STASH_OPEN_REMOTE_ORIGIN:origin,NEXT_PUBLIC_STASH_SYNC_URL:"wss://team-host.example:5693"};
  expect(()=>serverSyncUrl(settings)).toThrow(/loopback sync URL required/);
  expect(serverSyncUrl({...settings,STASH_SYNC_URL:"ws://127.0.0.1:5695"})).toBe("ws://127.0.0.1:5695");
});
it("the opaque site preview may read its revision but cannot use ordinary data routes",()=>{
  const opaque={origin:"null","sec-fetch-site":"cross-site"};
  expect(proxy(req("/makes/site/m_fixture/1/index.html","GET",opaque)).status).toBe(200);
  expect(proxy(req("/api/items","GET",opaque)).status).toBe(403);
  expect(proxy(req("/makes/site/m_fixture/1/index.html","POST",opaque)).status).toBe(403);
});

it.each([true,false])("proxy evidence never grants local authority (configured=%s)", configured=>{
  if (!configured) {
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",undefined);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
  }
  vi.stubEnv("STASH_ENABLE_BYOA","1");
  const localHost="127.0.0.1:5694";
  const evidence:Record<string,string>[]=[
    {"x-forwarded-proto":"https"},
    {"x-forwarded-for":"192.0.2.10"},
    {"x-forwarded-host":host},
    {"tailscale-headers-info":"fixture"},
  ];
  const paths=[["/api/agent/connect","GET"],["/connect-agents","GET"],["/api/agent/view","POST"],["/api/boards","POST"],["/api/auth/google/start","GET"]];
  for(const headers of evidence) for(const [path,method] of paths){
    const r=req(path!,method!,{host:localHost,...headers});
    r.headers.delete("origin");
    expect(proxy(r).status).toBe(403);
    expect(rejectForeignCaller(r)?.status).toBe(403);
    expect(()=>enforcePolicy(r,pathPolicy(path!,method!),path!,method!)).toThrow(/forbidden/);
    expect(()=>requestStoreScope(r)).toThrow(/forbidden/);
  }
  // Next's own normal loopback forwarding is not a proxy provenance signal.
  const local=req("/api/boards","GET",{host:localHost,origin:privateOrigin,
    "x-forwarded-proto":"http","x-forwarded-for":"127.0.0.1","x-forwarded-host":localHost});
  expect(proxy(local).status).toBe(200);
  expect(rejectForeignCaller(local)).toBeNull();
  if(configured){
    const remote=req("/api/boards","GET",{"x-forwarded-proto":"https","x-forwarded-for":"192.0.2.10","x-forwarded-host":host});
    expect(proxy(remote).status).toBe(200);
    expect(requestStoreScope(remote).role).toBe("owner");
  }
});
it("Google renderer retains the original request origin while remote settings are unset",()=>{
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",undefined);
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
  for(const [k,v] of Object.entries({STASH_AUTH_MODE:"google",STASH_WEB_PORT:"5694",STASH_SYNC_URL:"ws://127.0.0.1:5695",NEXT_PUBLIC_STASH_SYNC_URL:"wss://fixture.example",STASH_PUBLIC_ORIGIN:"https://fixture.example",STASH_OWNER_EMAIL:"owner@example.test",STASH_GOOGLE_CLIENT_ID:"fixture",STASH_GOOGLE_CLIENT_SECRET:"fixture"}))vi.stubEnv(k,v);
  expect(ownOrigin(new Request("https://fixture.example/api/makes/fixture/export"))).toBe("https://fixture.example");
  expect(ownOrigin(new Request("https://fixture.example/api/makes/fixture/save"))).toBe("https://fixture.example");
});
it("frames only same-origin app pages, keeping the Saver approval restriction",()=>{
  for(const path of ["/","/canvas/fixture","/b/fixture"]){
    const res=proxy(req(path));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  }
  const saver=proxy(req("/connect-extension"));
  expect(saver.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(saver.headers.get("x-frame-options")).toBe("DENY");
  // The revision handler retains its own complete restrictive CSP, not a middleware replacement.
  expect(proxy(req("/makes/site/m_fixture/1/index.html")).headers.has("content-security-policy")).toBe(false);
});
it("unlisted route or verb is never implicitly allowed",()=>{
  expect(remoteRouteAllowed("/api/new-route","GET")).toBe(false);
  expect(remoteRouteAllowed("/api/boards","PUT")).toBe(false);
  expect(remoteRouteAllowed("/api/boards","POST")).toBe(true);
  expect(remoteRouteAllowed("/api/boards/fixture","GET")).toBe(true); // existing dynamic route
  expect(remoteRouteAllowed("/api/boards/future","GET",true)).toBe(false); // unclassified declared template
  expect(()=>enforcePolicy(req("/api/boards/future"),"shared","/api/boards/future","GET")).toThrow(/forbidden/);
});
it.each([
  ["TEAM-HOST.example:5692",origin],["team-host.example.:5692",origin],
  ["team-host.example:443",origin],["user@team-host.example:5692",origin],
  ["lookalike-team-host.example:5692",origin],["team-host.example.other:5692",origin],
  [host,"http://"+host],[host,"null"],[host,origin+"/"],[host,"https://TEAM-HOST.example:5692"],
])("exact place rejects noncanonical Host or Origin (%s)",(badHost,badOrigin)=>{
  const remote=readRemoteOpen("open",process.env);
  expect(openPlaceProblem(remote,{headers:new Headers({host:badHost,origin:badOrigin}),method:"POST"},"http")).not.toBeNull();
});
