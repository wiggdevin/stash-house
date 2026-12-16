// @vitest-environment node
import { expect, it } from "vitest";
import { BASE, tempStore } from "./helpers";
import { fixtureScope } from "../../fixture-store";

tempStore("telemetry");
process.env.STASH_ENABLE_BYOA="1";
const { GET: thread } = await import("@/app/api/agent/conversations/[id]/route");
const { runChat } = await import("@/agent-server/runner");
const read = (id: string, query = "") => thread(new Request(BASE+"/api/agent/conversations/"+id+query,
  {headers:{host:new URL(BASE).host}}), {params:Promise.resolve({id})});

it("F5 names the required query and examples", async () => {
  const res = await read("missing");
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/scope is required.*\?scope=library.*\?scope=canvas:<id>/);
});
it("F7 returns the terminal state of the latest turn", async () => {
  const events = runChat(fixtureScope(), {scope:{type:"library"}, message:"Sort recent saves",
    context:{surface:"library",selectedNodeIds:[],itemIds:[]}}, {apiBase:BASE,signal:new AbortController().signal});
  for await (const event of events) if (event.type === "start") {
    const {GET:list} = await import("@/app/api/agent/conversations/route");
    const summary=await list(new Request(BASE+"/api/agent/conversations?scope=library",{headers:{host}}));
    expect((await summary.json()).conversations[0].run.id).toBe(event.runId);
    const res = await read(event.conversationId,"?scope=library");
    expect((await res.json()).run).toMatchObject({id:event.runId,state:"finished",reason:"finished",endedAt:expect.any(String)});
  }
});

const { GET, POST } = await import("@/app/api/agent/telemetry/route");
const { manage, beginMcp, work, authenticate } = await import("@/agent-server/connect/broker");
const { POST: mcp } = await import("@/app/api/agent/connect/mcp/route");
const { FAKE, post } = await import("./helpers");
const report = {kind:"difficult",feature:"Job lookup",what:"Cannot see job",idea:"Show access rules"} as const;
const host = new URL(BASE).host;
const path = "/api/agent/telemetry";
const readLog = async (q="") => GET(new Request(BASE+path+q,{headers:{host}}));
const pairing = (kind:"mcp"|"observer"|"companion") => {
  const c = manage("local",{action:"create",kind,name:"fixture",scope:kind==="observer"?{type:"canvas",canvasId:"fixture"}:{type:"library"}});
  if (!("token" in c) || !c.token) throw Error("No pairing");
  return c;
};
const call = (token:string) => post("/api/agent/connect/mcp",{jsonrpc:"2.0",id:1,method:"tools/call",
  params:{name:"report_friction",arguments:report}},{host,authorization:"Bearer "+token,accept:"application/json, text/event-stream"});

it("refuses non-loopback Host on read and write", async () => {
  const { localLogHost } = await import("@/agent-server/telemetry");
  expect(localLogHost("remote.test")).toBe(false);
  expect((await POST(post(path,report,{host:"remote.test"}))).status).toBe(403);
  expect((await GET(new Request(BASE+path,{headers:{host:"remote.test"}}))).status).toBe(403);
});
it("refuses oversized fields and missing ideas by name", async () => {
  for(const [key,size] of Object.entries({feature:81,what:601,idea:601,agent:61,model:61,canvasId:65})) {
    const res=await POST(post(path,{...report,[key]:"z".repeat(size)},{host}));
    expect(res.status,key).toBe(400);
    expect((await res.json()).error).toContain(key);
  }
  expect((await POST(post(path,{...report,idea:" "},{host}))).status).toBe(400);
});
it("observer cannot enter the writing broker or post with a bearer", async () => {
  const c=pairing("observer");
  await expect(beginMcp(call(c.token!),true)).rejects.toMatchObject({status:401});
  expect((await POST(post(path,report,{host,authorization:"Bearer "+c.token}))).status).toBe(403);
});
it("revoked pairing cannot file even after admission", async () => {
  const c=pairing("mcp");
  const pending=await beginMcp(call(c.token!),true);
  try {
    manage("local",{action:"revoke",id:pending.connection.id});
    expect(()=>pending.connection.budget.telemetry!.report(report)).toThrow();
    expect((await mcp(call(c.token!))).status).toBe(401);
  } finally {pending.release();}
});
it("Connect and approved companion jobs file under their own runs",async()=>{
  process.env.STASH_WEB_PORT="5560";
  const c=pairing("mcp");
  const res=await mcp(call(c.token!));
  expect((await res.json()).result.content[0].text).toContain('"id"');
  const companion=pairing("companion");
  const worker=authenticate(call(companion.token!),"companion");
  manage("local",{action:"send",id:worker.id,message:"private-job-input"});
  work(worker,{action:"poll"});
  const jobId=worker.job!.id;
  const approved=work(worker,{action:"approve",jobId,driver:"agy"});
  if (!("token" in approved) || !approved.token) throw Error("no run");
  expect((await mcp(call(approved.token))).status).toBe(200);
  work(worker,{action:"finish",jobId,ok:true,text:"private-job-output"});
  const result=await (await readLog("?door=companion&kind=difficult")).json();
  expect(result.records[0]).toMatchObject({runId:jobId,state:"finished",driver:"agy",idea:report.idea});
  expect(JSON.stringify(result)).not.toContain("private-job");
});
it("browser JSONL filters and redacts", async()=>{
  const res=await POST(post(path,{...report,what:"data:image/png;base64,hidden",idea:"Bearer hidden"},{host}));
  expect(res.status).toBe(201);
  const result=await readLog("?door=browser&kind=difficult&limit=1&since=2020-01-01T00:00:00Z&format=jsonl");
  expect(JSON.parse(await result.text())).toMatchObject({id:(await res.json()).id,what:"[redacted]",idea:"[redacted]"});
});
it("real stdio refusal and report survive without prompt or tool arguments",async()=>{
  process.env.STASH_CLAUDE_BIN=FAKE("telemetry");
  const events=runChat(fixtureScope(),{scope:{type:"library"},message:"private-chat-input",context:{surface:"library",selectedNodeIds:[],itemIds:[]}},
    {apiBase:BASE,signal:new AbortController().signal});
  for await (const event of events) if(event.type==="error") throw Error(event.code ?? "error");
  const result=await (await readLog("?door=chat")).json();
  expect(result.records).toContainEqual(expect.objectContaining({tool:"generate_image",ok:false,friction:true,unreported:false}));
  expect(result.records).toContainEqual(expect.objectContaining({kind:"blocked",idea:expect.stringContaining("approval")}));
  expect(JSON.stringify(result)).not.toMatch(/fixture-private-input|private-chat-input/);
},15000);

it("marks unreported runs, bounds reports and maps timeout reasons",async()=>{
  const {telemetry} = await import("@/agent-server/telemetry");
  const log = telemetry("isolated");
  const run = {id:"unit-run",door:"chat",model:"fixture",driver:"fake",scope:"library",conversationId:"test"} as const;
  log.start(run);
  expect(log.latest("test")).toMatchObject({state:"running",endedAt:null});
  log.tool(run.id,"view_items",123,"this run may call view_items at most 8 times; private");
  expect(log.list({kind:"unreported",limit:10})).toHaveLength(1);
  expect(log.list({kind:"friction",limit:1})[0]).toMatchObject({durationMs:123,error:"this run may call view_items at most 8 times"});
  for(let i=0;i<50;i++) expect(log.report(run.id,report)).toBeTruthy();
  expect(log.report(run.id,report)).toBeNull();
  log.finish(run.id,"ceiling");
  expect(log.latest("test")).toMatchObject({state:"killed",reason:"ceiling"});
  expect(log.list({kind:"unreported",limit:10})).toHaveLength(0);
  expect(telemetry("another").latest("test")).toBeNull();
});

it("retains 2000 complete histories and prunes related events",async()=>{
  const {telemetry} = await import("@/agent-server/telemetry");
  const log = telemetry("retention");
  for (let i=0;i<=2000;i++) {
    log.start({id:"sample-"+i,conversationId:"thread-"+i,door:"chat",model:"fixture",driver:"fake",scope:"library"});
    if (!i) log.report("sample-0",report);
  }
  expect(log.latest("thread-0")).toBeNull();
  expect(log.latest("thread-1")).toBeTruthy();
  expect(log.list({kind:"difficult",limit:1})).toEqual([]);
});
const { POST: chat } = await import("@/app/api/agent/chat/route");
const { ndjson } = await import("./helpers");
const { ChatEventSchema, ConversationResponseSchema, ConversationsResponseSchema } = await import("@stash/schema");
const request = {scope:{type:"library"},message:"Find a reference",context:{surface:"library",selectedNodeIds:[],itemIds:[]}};
const send = () => chat(post("/api/agent/chat",request));

it("W48 exposes both failures on done and both conversation endpoints",async()=>{
  process.env.STASH_CLAUDE_BIN=FAKE("two-errors");
  const events=await ndjson(await send()).rest();
  const done=ChatEventSchema.parse(events.at(-1));
  const outcome={toolCalls:2,toolErrors:2,failedTools:["search_library","get_item"]};
  expect(done).toMatchObject({type:"done",...outcome});
  if(done.type!=="done") throw Error("missing done");
  const detail=ConversationResponseSchema.parse(await (await read(done.conversationId,"?scope=library")).json());
  expect(detail.run).toMatchObject({state:"finished",...outcome});
  const {GET:list}=await import("@/app/api/agent/conversations/route");
  const summary=await list(new Request(BASE+"/api/agent/conversations?scope=library",{headers:{host}}));
  expect(ConversationsResponseSchema.parse(await summary.json()).conversations.find(c=>c.id===done.conversationId)?.run).toEqual(detail.run);
});

it("W25 names only the blocking scope and its handle reaches a final state",async()=>{
  process.env.STASH_CLAUDE_BIN=FAKE("ok");
  const first=ndjson(await send());
  const {agentGlobals}=await import("@/agent-server/state");
  const live=Array.from(agentGlobals().runs.values())[0]!;
  const foreign={...live,scope:"canvas:foreign",runId:"foreign",conversationId:"other"};
  const runs=agentGlobals().runs;
  runs.delete(live.runId);
  runs.set(foreign.runId,foreign);
  runs.set(live.runId,live);
  try {
    const busy=await send();
    expect(busy.status).toBe(409);
    const event=ChatEventSchema.parse(await busy.json());
    expect(event).toMatchObject({code:"busy",runId:live.runId,conversationId:live.conversationId,startedAt:expect.any(String)});
    const log=await (await readLog("?door=chat&kind=run")).json();
    expect(log.records.find((r:{id:string})=>r.id===live.runId)?.startedAt).toEqual(
      event.type==="error" ? event.startedAt : null);
    const events=await first.rest();
    expect(events[0]).toMatchObject({type:"start",runId:live.runId});
    expect((await (await read(live.conversationId,"?scope=library")).json()).run).toMatchObject({id:live.runId,state:"finished"});
  } finally {runs.delete(foreign.runId);await first.rest();}
});

it("W5 names a missing USER before CLI launch",async()=>{
  process.env.STASH_CLAUDE_BIN=FAKE("ok");
  const {vi}=await import("vitest");
  vi.stubEnv("USER",undefined);
  try {
    const res=await send();
    const events=await ndjson(res).rest();
    expect(res.status).toBe(503);
    expect(events).toMatchObject([{code:"spawn_failed",message:expect.stringContaining("USER")}]);
  } finally {vi.unstubAllEnvs();}
});
it("W5 still runs when only LOGNAME is missing",async()=>{
  process.env.STASH_CLAUDE_BIN=FAKE("ok");
  const {vi}=await import("vitest");
  vi.stubEnv("LOGNAME",undefined);
  try {
    const res=await send();
    const events=await ndjson(res).rest();
    expect(res.status).toBe(200);
    expect(events[0]).toMatchObject({type:"start"});
  } finally {vi.unstubAllEnvs();}
});

it("keeps app ids but scrubs bare pairing tokens even next to ids",async()=>{
  const ids=["c","r","m","g"].map(p=>p+"_"+"a".repeat(32)).join(" ")+" 12345678-1234-1234-1234-123456789abc";
  await POST(post(path,{...report,what:ids,idea:ids+" "+"x".repeat(43)},{host}));
  expect((await (await readLog("?door=browser&kind=difficult")).json()).records[0]).toMatchObject({what:ids,idea:"[redacted]"});
  await POST(post(path,{...report,what:"r_"+"a".repeat(41),idea:"x".repeat(43)},{host}));
  expect((await (await readLog("?door=browser&kind=difficult")).json()).records[0]).toMatchObject({what:"[redacted]",idea:"[redacted]"});
});

it("filters observer runs separately",async()=>{
  pairing("observer");
  expect((await (await readLog("?door=observer")).json()).records[0]).toMatchObject({door:"observer",driver:"observer"});
});

it("records one limit marker after 500 tools independently of reports",async()=>{
  const {telemetry}=await import("@/agent-server/telemetry");
  const log=telemetry("limit");
  log.start({id:"cap",driver:"mcp",door:"connect-mcp",scope:"library",model:"unknown"});
  log.report("cap",report);
  for(let i=0;i<503;i++) log.tool("cap","get_item",1);
  const rows=log.list({limit:1000});
  expect(rows.filter(r=>r.tool)).toHaveLength(500);
  expect(rows.filter(r=>r.kind==="limit")).toHaveLength(1);
  expect(rows[0]).toMatchObject({error:"Log limit reached"});
});

it("closes stale Connect runs on initialization without ending live pairings",async()=>{
  const {telemetry}=await import("@/agent-server/telemetry");
  const log=telemetry("restart");
  for(const id of ["old","current"]) log.start({id,driver:"mcp",door:"connect-mcp",scope:"library",model:"unknown"});
  const {getIdentityStore}=await import("@stash/data");
  const db=getIdentityStore().db;
  db.exec("UPDATE telemetry_runs SET startedAt='2000-01-01' WHERE id='old'");
  const {vi}=await import("vitest");
  vi.resetModules();
  const fresh=(await import("@/agent-server/telemetry")).telemetry("restart").list({limit:10});
  expect(fresh.find(r=>r.id==="old")).toMatchObject({state:"killed",reason:"server_restart"});
  expect(fresh.find(r=>r.id==="current")).toMatchObject({state:"running"});
});
