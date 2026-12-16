import { expect,it } from "vitest";
import { openIdentityStore,requireCanvasPhase,signInGoogle,readAuthSession,startAgentRun,verifyAgentRun,endAgentRun,takeAgentRunSearch,liveAgentRun,SESSION_IDLE_MS,randomAuthToken,Store } from "../src";
it("strict shape rejects an old marked authority layout before service use",()=>{
  const store=openIdentityStore(":memory:");
  try{
    store.db.exec("DROP TRIGGER agent_runs_end");
    expect(()=>requireCanvasPhase(store)).toThrow(/rebuild from frozen input/);
  }finally{store.db.close();}
});
it("run token proof, three deadlines, read-only session clock, permanent end and atomic search budget",()=>{
  const store=openIdentityStore(":memory:"),now=Date.now();
  try{
    const cookie=signInGoogle(store,"fixture","fixture@example.test","fixture@example.test",null,now)!;
    const session=readAuthSession(store,cookie,now)!;
    const scope={workspaceId:"personal",userId:session.userId};
    new Store(scope,store.db).registerCanvas("one","One");
    const runId="r_"+"c".repeat(32);
    const actor={...scope,runId,sessionId:session.id,canvasId:"one",tools:["search_web_references"]};
    const {token,deadlineAt}=startAgentRun(store,actor,9_999_999,now);
    expect(deadlineAt).toBe(now+300_000);
    expect(!!verifyAgentRun(store,runId,token,now+1)).toBe(true);
    expect(verifyAgentRun(store,runId,randomAuthToken(),now+1)).toBeNull();
    expect(store.db.prepare("SELECT last_seen_at FROM sessions WHERE id=?").get(session.id)?.last_seen_at).toBe(now);
    expect(takeAgentRunSearch(store,runId,3,now)).toBe(true);
    expect(takeAgentRunSearch(store,runId,3,now)).toBe(true);
    expect(takeAgentRunSearch(store,runId,3,now)).toBe(true);
    expect(takeAgentRunSearch(store,runId,3,now)).toBe(false);
    expect(verifyAgentRun(store,runId,token,deadlineAt)).toBeNull();
    store.db.prepare("UPDATE sessions SET last_seen_at=? WHERE id=?").run(now-SESSION_IDLE_MS,session.id);
    expect(verifyAgentRun(store,runId,token,now)).toBeNull();
    store.db.prepare("UPDATE sessions SET last_seen_at=?,expires_at=? WHERE id=?").run(now,now+1000,session.id);
    expect(verifyAgentRun(store,runId,token,now+1000)).toBeNull();
    endAgentRun(store,runId,now+1);
    expect(verifyAgentRun(store,runId,token,now+2)).toBeNull();
    expect(()=>store.db.prepare("UPDATE agent_runs SET ended_at=NULL WHERE id=?").run(runId)).toThrow(/permanent/);
  }finally{store.db.close();}
});

it("a session run asked for the 30-minute ceiling is still capped at 300 000 ms (fixback D item 1)",()=>{
  const store=openIdentityStore(":memory:"),now=Date.now();
  try{
    const cookie=signInGoogle(store,"fixture","fixture@example.test","fixture@example.test",null,now)!;
    const session=readAuthSession(store,cookie,now)!;
    const scope={workspaceId:"personal",userId:session.userId};
    new Store(scope,store.db).registerCanvas("one","One");
    const runId="r_"+"d".repeat(32);
    const {token}=startAgentRun(store,{...scope,runId,sessionId:session.id,canvasId:"one",tools:["search_web_references"]},1_800_000,now);
    expect(!!verifyAgentRun(store,runId,token,now+299_999)).toBe(true);
    expect(liveAgentRun(store,runId,now+300_000)).toBeNull();
    expect(verifyAgentRun(store,runId,token,now+300_000)).toBeNull();
  }finally{store.db.close();}
});

it("a store-phase database reports the missing canvas phase, not a corrupt authority layout",async()=>{
  const {DatabaseSync}=await import("node:sqlite");
  const {mkdtempSync}=await import("node:fs");
  const {join,dirname}=await import("node:path");
  const {IDENTITY_SCHEMA}=await import("../src/auth-schema");
  const {TABLES_PHASE_VERSION,STORE_PHASE_VERSION,WORKSPACE_SCHEMA}=await import("../src/workspace-schema");
  const path=join(mkdtempSync(join(dirname(process.env.STASH_DB!),"missing-canvas-phase-")),"stash.db");
  const db=new DatabaseSync(path);
  db.exec(IDENTITY_SCHEMA+WORKSPACE_SCHEMA);
  const marker=db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)");
  marker.run(TABLES_PHASE_VERSION,"fixture","fixture","fixture@example.test");
  marker.run(STORE_PHASE_VERSION,"fixture","fixture","fixture@example.test");
  db.close();
  expect(()=>openIdentityStore(path)).toThrow(/apply canvas migration phase/);
});
