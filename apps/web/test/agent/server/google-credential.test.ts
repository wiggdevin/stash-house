// @vitest-environment node
import { mkdirSync,mkdtempSync,existsSync,readFileSync,readdirSync,writeFileSync,unlinkSync } from "node:fs";
import { join,resolve } from "node:path";
import type { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { beforeEach,afterEach,expect,it,vi } from "vitest";
import { getIdentityStore,signInGoogle,readAuthSession,startAgentRun } from "@stash/data";
import { createRunCredential } from "@/agent-server/run-credential";
import { runnerAvailability } from "@/agent-server/models";
import { POST } from "@/app/api/agent/chat/route";
import { FAKE } from "./helpers";
let dir:string,session:string;
beforeEach(()=>{
  const parent=resolve("../../.tmp/credential-fixtures");mkdirSync(parent,{recursive:true});dir=mkdtempSync(join(parent,"fixture-"));
  mkdirSync(join(dir,"library"));writeFileSync(join(dir,"library/library.json"),'{"version":1,"generated":"fixture","boards":[],"items":[]}');
  for(const [key,value] of Object.entries({STASH_AUTH_MODE:"google",STASH_PUBLIC_ORIGIN:"https://fixture.test",STASH_WEB_PORT:"5540",STASH_SYNC_URL:"ws://127.0.0.1:5541",NEXT_PUBLIC_STASH_SYNC_URL:"ws://127.0.0.1:5541",STASH_GOOGLE_CLIENT_ID:"fixture",STASH_GOOGLE_CLIENT_SECRET:"fixture",STASH_OWNER_EMAIL:"fixture@example.test",STASH_CLAUDE_BIN:FAKE("credential-probe"),STASH_DB:join(dir,"stash.db"),STASH_CANVAS_DB:join(dir,"canvas.db"),STASH_STORE_MEDIA:join(dir,"store"),STASH_DATA_HOME:join(dir,"library")}))vi.stubEnv(key,value);
  session=signInGoogle(getIdentityStore(),"fixture","fixture@example.test","fixture@example.test",null)!;
});
afterEach(()=>vi.unstubAllEnvs());
async function until(check:()=>boolean){for(let i=0;i<200;i++){if(check())return;await delay(20);}throw Error("credential fixture timed out");}
const paths=()=>join(dir,"agent-run-credentials");
function chat(conversationId?:string,signal?:AbortSignal){
  return POST(new Request("https://fixture.test/api/agent/chat",{method:"POST",headers:{host:"fixture.test",origin:"https://fixture.test","x-stash-workspace":"personal","content-type":"application/json",cookie:"__Host-stash_session="+session},body:JSON.stringify({scope:{type:"library"},context:{surface:"library",itemIds:[],selectedNodeIds:[]},message:"Find references",conversationId}),signal}));
}
async function opened(){
  await until(()=>existsSync(join(dir,"probe-ready")));
  const files=readdirSync(paths());expect(files.length).toBe(1);
  const file=join(paths(),files[0]!,"credential");
  const token=readFileSync(file,"utf8");
  const probe=JSON.parse(readFileSync(join(dir,"probe-ready"),"utf8"));
  expect(probe.private).toBe(true);
  return {file,token,resume:probe.resume,pid:probe.pid as number};
}
it("one compliant CLI uses only a path in launch and resume; normal and failure ends remove it",async()=>{
  const response=await chat();expect(response.status).toBe(200);
  const text=response.text(),first=await opened();
  expect(first.resume).toBe(false);
  writeFileSync(join(dir,"probe-finish"),"success");
  const stream=await text;expect(stream.includes(first.token)).toBe(false);expect(existsSync(first.file)).toBe(false);
  const conversationId=JSON.parse(stream.split("\n")[0]!).conversationId;
  unlinkSync(join(dir,"probe-ready"));unlinkSync(join(dir,"probe-finish"));
  const second=await chat(conversationId);expect(second.status).toBe(200);
  const text2=second.text(),resumed=await opened();
  expect(resumed.resume).toBe(true);expect(resumed.file===first.file).toBe(false);
  writeFileSync(join(dir,"probe-finish"),"failure");
  const failed=await text2;expect(failed.includes(resumed.token)).toBe(false);expect(existsSync(resumed.file)).toBe(false);
  const db=getIdentityStore().db;expect(db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get()?.n).toBe(0);
});
it("cancellation revokes and removes the file",async()=>{
  const ctl=new AbortController(),response=await chat(undefined,ctl.signal);
  const text=response.text(),run=await opened();ctl.abort();
  const stream=await text;expect(stream.includes(run.token)).toBe(false);expect(existsSync(run.file)).toBe(false);
  expect(getIdentityStore().db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get()?.n).toBe(0);
});
async function registerFixture(){
  vi.stubEnv("NEXT_RUNTIME","nodejs");vi.stubEnv("NEXT_PHASE",undefined);
  const {agentGlobals}=await import("@/agent-server/state");
  const key=Symbol.for("stash.agent.startup"),global=globalThis as Record<symbol,unknown>;
  delete global[key];
  const events=["exit","SIGTERM","SIGINT"] as const;
  const emitter=process as unknown as EventEmitter;
  const before=events.map(event=>new Set(emitter.listeners(event)));
  await (await import("@/instrumentation")).register();
  const added=events.map((event,i)=>({event,listeners:emitter.listeners(event).filter(fn=>!before[i]!.has(fn))}));
  return {exit:added[0]!.listeners[0]!,sigterm:added[1]!.listeners[0]!,cleanup(){
    for(const {event,listeners} of added)for(const fn of listeners)emitter.removeListener(event,fn as () => void);
    delete global[key];
    delete agentGlobals().shuttingDown;
  }};
}
it("exit hook immediately kills the detached fake CLI and ends its authority",async()=>{
  const hook=await registerFixture(),ctl=new AbortController();
  const response=await chat(undefined,ctl.signal),text=response.text();
  try{
    const run=await opened();
    expect(run.pid).toBeGreaterThan(0);
    process.kill(run.pid,0);
    const kill=vi.spyOn(process,"kill");
    try{
      (hook.exit as (code:number)=>void)(0);
      expect(kill).toHaveBeenCalledWith(-run.pid,"SIGKILL");
    }finally{kill.mockRestore();}
    await until(()=>{try{process.kill(run.pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==="ESRCH";}});
    expect(existsSync(run.file)).toBe(false);
    expect(getIdentityStore().db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get()?.n).toBe(0);
  }finally{ctl.abort();await text;hook.cleanup();}
});
it("SIGTERM listener kills the detached fake CLI before Next drains, and leaves other listeners in place",async()=>{
  const hook=await registerFixture(),ctl=new AbortController();
  const next=()=>{};
  process.on("SIGTERM",next);
  const response=await chat(undefined,ctl.signal),text=response.text();
  try{
    const run=await opened();
    process.kill(run.pid,0);
    const kill=vi.spyOn(process,"kill"),exit=vi.spyOn(process,"exit").mockImplementation((()=>undefined) as never);
    try{
      expect(hook.sigterm).toBeTypeOf("function");
      (hook.sigterm as ()=>void)();
      expect(kill).toHaveBeenCalledWith(-run.pid,"SIGKILL");
      expect(exit).not.toHaveBeenCalled();
    }finally{kill.mockRestore();exit.mockRestore();}
    expect(process.listeners("SIGTERM")).toContain(next);
    await until(()=>{try{process.kill(run.pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==="ESRCH";}});
    expect(existsSync(run.file)).toBe(false);
    expect(getIdentityStore().db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get()?.n).toBe(0);
  }finally{process.removeListener("SIGTERM",next);ctl.abort();await text;hook.cleanup();}
});
it("startup ends abandoned rows and deletes only abandoned credential paths",async()=>{
  const identity=getIdentityStore(),actor=readAuthSession(identity,session)!;
  const runId="r_"+"a".repeat(32);
  const {token}=startAgentRun(identity,{runId,workspaceId:"personal",userId:actor.userId,sessionId:actor.id,canvasId:null,tools:["list_boards"]},300000);
  const file=createRunCredential(token,runId);
  const unrelated=join(dir,"agent-work");mkdirSync(unrelated);writeFileSync(join(unrelated,"fixture"),"preserved");
  const hook=await registerFixture();
  try{
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(unrelated,"fixture"))).toBe(true);
    expect(identity.db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get()?.n).toBe(0);
  }finally{hook.cleanup();}
});
it("unverified driver handoffs are fenced before availability checks",()=>{
  const home=join(dir,"fake-home");
  mkdirSync(join(home,".codex"),{recursive:true});writeFileSync(join(home,".codex/auth.json"),"{}");
  mkdirSync(join(home,"Library/Keychains"),{recursive:true});
  vi.stubEnv("STASH_CODEX_BIN",FAKE("credential-probe"));vi.stubEnv("STASH_AGY_BIN",FAKE("credential-probe"));
  for(const runner of ["codex-cli","agy-cli"] as const){
    expect(runnerAvailability(runner,undefined,home)).toEqual({available:false,reason:"This CLI is not enabled for private run credentials."});
  }
  vi.stubEnv("STASH_AUTH_MODE","open");
  expect(runnerAvailability("codex-cli",undefined,home).available).toBe(true);
  if(process.platform==="darwin")expect(runnerAvailability("agy-cli",undefined,home).available).toBe(true);
  expect(runnerAvailability("claude-cli",undefined,home).available).toBe(true);
});
