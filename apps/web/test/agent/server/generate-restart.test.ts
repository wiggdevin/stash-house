// @vitest-environment node
import { rmSync } from "node:fs";
import type { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore, withApproval } from "./helpers";

const dir = tempStore("generate-restart");
const { AgentStore, getIdentityStore, getStore } = await import("@stash/data");
const { listItemNodes, frameChildren, createFrame, LOCAL } = await import("@stash/doc");
const { mockProvider } = await import("@/agent-server/providers/mock");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { recoverOpenJobs } = await import("@/agent-server/jobs");
const generate = await import("@/app/api/generate/route");
let sync: Awaited<ReturnType<typeof startTestSync>>;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  fixtureScope("restart");
  process.env.STASH_GEN_DAILY_CAP = "100";
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
}, 35000);

afterAll(async () => {
  await settleJobs();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

it("resumes an accepted generation after losing its in-memory follower; duplicate recovery lands and charges once", async () => {
  const scope = fixtureScope();
  const store = agentStore(scope);
  // The provider has accepted the job but its first follower never returns, as when the web process dies.
  const blocked = vi.spyOn(mockProvider, "follow").mockImplementationOnce(() => new Promise(() => {}));
  const create = vi.spyOn(mockProvider, "submit");
  try {
    const res = await generate.POST(post("/api/generate", await withApproval({
      mode: "generate", prompt: "restart proof", maxCredits: 1, canvas: { canvasId: "restart" },
    })));
    expect(res.status).toBe(202);
    const { job } = await res.json();
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
    expect(store.getJob(job.id)?.providerJobId).toMatch(/^mock:/);
    // Simulate process loss: no running promise, no recovery flag, no approval book.
    agentGlobals().jobs.clear();
    agentGlobals().recovered = false;
    Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals"));
    recoverOpenJobs(scope);
    // Even a second recovery while the first is following must not make another result.
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    await settleJobs();
    expect(store.getJob(job.id)?.status).toBe("success");
    expect(create).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(2);
    const nodes = await withFixtureDoc(sync.hocuspocus, "restart", listItemNodes);
    expect(nodes.filter(n => n.itemId === job.itemId)).toHaveLength(1);
    expect(nodes.find(n => n.itemId === job.itemId)?.id).toBe(job.nodeId);
    expect(nodes.find(n => n.itemId === job.itemId)?.genStatus ?? null).toBeNull();
    const rows = getIdentityStore().db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(job.id);
    expect(rows.map(r => r.credits)).toEqual([1]);
  } finally {
    agentGlobals().jobs.clear();
    vi.restoreAllMocks();
  }
}, 20000);

it("an interrupted submit with no provider id ends unknown and retains the spend reservation", async () => {
  const scope = fixtureScope();
  const store = agentStore(scope);
  const create = vi.spyOn(mockProvider, "submit").mockImplementationOnce(() => new Promise(() => {}));
  try {
    const body = await withApproval({ mode: "generate", prompt: "unknown submit", maxCredits: 1 });
    const res = await generate.POST(post("/api/generate", body));
    expect(res.status).toBe(202);
    const { job } = await res.json();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(store.getJob(job.id)).toMatchObject({ status: "in_progress" });
    expect(store.getJob(job.id)?.providerJobId).toBeUndefined();
    agentGlobals().jobs.clear();
    agentGlobals().recovered = false;
    Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals"));
    recoverOpenJobs(scope);
    await settleJobs();
    expect(store.getJob(job.id)).toMatchObject({ status: "failure", outcome: "unknown" });
    const replay = await generate.POST(post("/api/generate", body));
    expect(replay.status).toBe(202);
    expect((await replay.json()).job).toMatchObject({ id: job.id, status: "failure", outcome: "unknown" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(getIdentityStore().db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(job.id).map(r => r.credits)).toEqual([1]);
  } finally {
    agentGlobals().jobs.clear();
    vi.restoreAllMocks();
  }
});

it("recovery after the frame write but before final status acknowledges the original layer and item", async () => {
  const scope = fixtureScope("restart-frame");
  const store = agentStore(scope);
  const frameId = await withFixtureDoc(sync.hocuspocus, "restart-frame", doc =>
    createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 512, height: 512 }, LOCAL));
  const create = vi.spyOn(mockProvider, "submit");
  const follow = vi.spyOn(mockProvider, "follow");
  try {
    const req = { mode: "generate", prompt: "frame restart proof", maxCredits: 1, canvas: { canvasId: "restart-frame", frameId } };
    const res = await generate.POST(post("/api/generate", await withApproval(req)));
    expect(res.status).toBe(202);
    const { job } = await res.json();
    await settleJobs();
    const done = store.getJob(job.id)!;
    expect(done).toMatchObject({ status: "success", landing: { placed: true } });
    const item = getStore(scope).getItem(done.itemId);
    // Crash window: both canvas and item are durable; the final job row write never happened.
    store.putJob({ ...done, status: "in_progress", landing: undefined });
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    await settleJobs();
    const recovered = store.getJob(job.id);
    expect(recovered).toMatchObject({ status: "success", landing: done.landing });
    const layers = await withFixtureDoc(sync.hocuspocus, "restart-frame", doc => frameChildren(doc, frameId));
    expect(layers.filter(n => n.type === "layer" && n.itemId === job.itemId).map(n => n.id)).toEqual([done.landing!.layerId]);
    expect(getStore(scope).getItem(done.itemId)).toEqual(item);
    expect(create).toHaveBeenCalledTimes(1);
    expect(follow).toHaveBeenCalledTimes(1);
    expect(getIdentityStore().db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(job.id).map(r => r.credits)).toEqual([1]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("a recovered provider failure refunds the mock reservation without submitting again", async () => {
  const scope = fixtureScope();
  const store = agentStore(scope);
  const create = vi.spyOn(mockProvider, "submit");
  const blocked = vi.spyOn(mockProvider, "follow").mockImplementationOnce(() => new Promise(() => {}));
  process.env.STASH_MOCK_GEN_FAIL = "provider_error";
  try {
    const res = await generate.POST(post("/api/generate", await withApproval({
      mode: "generate", prompt: "failed after restart", maxCredits: 1,
    })));
    expect(res.status).toBe(202);
    const { job } = await res.json();
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledTimes(1));
    expect(store.getJob(job.id)?.providerJobId).toMatch(/^mock:/);
    delete process.env.STASH_MOCK_GEN_FAIL; // the provider receipt, not process settings, fixes the outcome
    agentGlobals().jobs.clear();
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    await settleJobs();
    expect(store.getJob(job.id)).toMatchObject({ status: "failure", errorCode: "provider_error" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(getIdentityStore().db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(job.id)).toEqual([]);
  } finally {
    delete process.env.STASH_MOCK_GEN_FAIL;
    agentGlobals().jobs.clear();
    vi.restoreAllMocks();
  }
});

type HeldFollow = { resolve: () => void; reject: (error: Error) => void };
async function heldJob(canvasId?: string) {
  const actual = mockProvider.follow;
  let held!: HeldFollow;
  const spy = vi.spyOn(mockProvider, "follow").mockImplementationOnce(async (id, input) => {
    const result = await actual(id, input);
    return new Promise((resolve, reject) => { held = { resolve: () => resolve(result), reject }; });
  });
  const response = await generate.POST(post("/api/generate", await withApproval({
    mode: "generate", prompt: "held restart proof", maxCredits: 1, ...(canvasId ? { canvas: { canvasId } } : {}),
  })));
  expect(response.status).toBe(202);
  const { job } = await response.json();
  await vi.waitFor(() => expect(held).toBeDefined());
  const original = agentGlobals().jobs.get(job.id)!;
  spy.mockRestore();
  return { job, release: () => held.resolve(), reject: held.reject, original };
}
function loseFollowers() {
  agentGlobals().jobs.clear();
  agentGlobals().recovered = false;
  Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals"));
}

it("F1: missing and invalid context do not prevent a healthy accepted job from recovering", async () => {
  const scope = fixtureScope(), store = agentStore(scope), db = getIdentityStore().db;
  const missing = await heldJob();
  const invalid = await heldJob();
  const good = await heldJob();
  const context = store.getFollowContext(missing.job.id)!;
  db.prepare("DELETE FROM generation_follow WHERE job_id=?").run(missing.job.id);
  db.prepare("UPDATE generation_follow SET context_json='{}' WHERE job_id=?").run(invalid.job.id);
  loseFollowers();
  try {
    expect(() => recoverOpenJobs(scope)).not.toThrow();
    await settleJobs();
    expect(agentGlobals().recovered).toBe(true);
    for (const id of [missing.job.id, invalid.job.id]) {
      expect(store.getJob(id)).toMatchObject({ status: "failure", outcome: "unknown", errorCode: "internal" });
      expect(db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(id)?.credits).toBe(1);
    }
    expect(store.getJob(good.job.id)?.status).toBe("success");
  } finally {
    if (!store.getJob(missing.job.id) || store.getJob(missing.job.id)!.status === "in_progress") {
      store.putFollowContext(missing.job.id, context);
      db.prepare("UPDATE generation_follow SET context_json=? WHERE job_id=?").run(JSON.stringify(context),invalid.job.id);
      agentGlobals().recovered = false;
      recoverOpenJobs(scope);
      await settleJobs();
    }
  }
});

it("F2: a failed initial read cannot reject the background job, even if writing failure also fails", async () => {
  const scope = fixtureScope();
  const held = await heldJob();
  loseFollowers();
  const { AgentStore } = await import("@stash/data");
  const read = vi.spyOn(AgentStore.prototype, "getJob").mockImplementation(() => { throw new Error("synthetic read failure"); });
  try {
    recoverOpenJobs(scope);
    const done = agentGlobals().jobs.get(held.job.id)!;
    await expect(done).resolves.toBeUndefined();
    expect(agentGlobals().jobs.has(held.job.id)).toBe(false);
  } finally {
    read.mockRestore();
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    await settleJobs();
  }
});

it("F3: a delayed failing follower cannot refund or overwrite a completed recovery", async () => {
  const scope = fixtureScope(), store = agentStore(scope), db = getIdentityStore().db;
  const old = await heldJob();
  loseFollowers();
  recoverOpenJobs(scope);
  await settleJobs();
  expect(store.getJob(old.job.id)?.status).toBe("success");
  old.reject(new Error("synthetic late failure"));
  await old.original;
  expect(store.getJob(old.job.id)?.status).toBe("success");
  expect(db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(old.job.id).map(r=>r.credits)).toEqual([1]);
});

it("F3: two completing followers keep one item, original root node and ledger row", async () => {
  const scope = fixtureScope(), store = agentStore(scope), db = getIdentityStore().db;
  const old = await heldJob("restart");
  loseFollowers();
  recoverOpenJobs(scope);
  await settleJobs();
  const before = getStore(scope).getItem(old.job.itemId);
  old.release();
  await old.original;
  expect(store.getJob(old.job.id)?.status).toBe("success");
  expect(getStore(scope).getItem(old.job.itemId)).toEqual(before);
  expect(db.prepare("SELECT count(*) n FROM items WHERE id=?").get(old.job.itemId)?.n).toBe(1);
  expect(db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(old.job.id).map(r=>r.credits)).toEqual([1]);
  const nodes = await withFixtureDoc(sync.hocuspocus, "restart", listItemNodes);
  expect(nodes.filter(n=>n.itemId===old.job.itemId).map(n=>n.id)).toEqual([old.job.nodeId]);
});

it("F5: startup recovers a root job before any generation route is called", async () => {
  const scope = fixtureScope(), store = agentStore(scope);
  const old = await heldJob("restart");
  loseFollowers();
  vi.stubEnv("NEXT_RUNTIME","nodejs"); vi.stubEnv("NEXT_PHASE",undefined);
  const key=Symbol.for("stash.agent.startup"), global=globalThis as Record<symbol,unknown>;
  delete global[key];
  const events=["exit","SIGTERM","SIGINT"] as const;
  const emitter=process as unknown as EventEmitter;
  const before=events.map(e=>new Set(emitter.listeners(e)));
  try {
    await (await import("@/instrumentation")).register();
    await settleJobs();
    expect(store.getJob(old.job.id)?.status).toBe("success");
  } finally {
    for (const [i,e] of events.entries()) for (const fn of emitter.listeners(e)) if (!before[i]!.has(fn)) emitter.removeListener(e,fn as () => void);
    delete global[key];
    vi.unstubAllEnvs();
    agentGlobals().recovered = false;
    recoverOpenJobs(scope);
    await settleJobs();
  }
});

it("F5: options starts lazy recovery and releases unsubmitted reservations before cap read", async () => {
  const scope = fixtureScope(), store = agentStore(scope);
  const old = await heldJob();
  const job = store.getJob(old.job.id)!;
  store.putJob({...job, status:"initiated", providerJobId:undefined});
  loseFollowers();
  const { GET } = await import("@/app/api/generate/options/route");
  const before = store.spentOn((await import("@/agent-server/costs")).localDay());
  const res = await GET(new Request("http://127.0.0.1:5351/api/generate/options"));
  expect(res.status).toBe(200);
  expect((await res.json()).cap.spentToday).toBe(before-1);
  expect(store.getJob(job.id)).toMatchObject({status:"failure", outcome:"unknown"});
});

it("F7: an accepted job older than the deadline ends timeout without following or refunding", async () => {
  const scope = fixtureScope(), store = agentStore(scope), db = getIdentityStore().db;
  const old=await heldJob();
  const prior=store.getJob(old.job.id)!;
  store.putJob({...prior, createdAt:new Date(Date.now()-8*60_000).toISOString()});
  loseFollowers();
  const follow=vi.spyOn(mockProvider,"follow"), submit=vi.spyOn(mockProvider,"submit");
  try {
    recoverOpenJobs(scope);
    await settleJobs();
    expect(store.getJob(old.job.id)).toMatchObject({status:"failure",errorCode:"provider_timeout"});
    expect(follow).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(old.job.id)?.credits).toBe(1);
  } finally { vi.restoreAllMocks(); }
});

it("S4: recovery restores a frame's slot until the accepted follower settles", async () => {
  const scope=fixtureScope("restart-slot");
  const frameId=await withFixtureDoc(sync.hocuspocus,"restart-slot",doc=>createFrame(doc,{makeType:"ad",presetId:"custom",x:0,y:0,width:512,height:512},LOCAL));
  const body={mode:"generate",prompt:"frame slot",maxCredits:1,canvas:{canvasId:"restart-slot",frameId}};
  const first=await withApproval(body), second=await withApproval({...body,prompt:"second frame job"});
  let release!:()=>void;
  const actual=mockProvider.follow;
  const spy=vi.spyOn(mockProvider,"follow").mockImplementationOnce(()=>new Promise(()=>{})).mockImplementationOnce(async(id,input)=>{
    const result=await actual(id,input);
    return new Promise(resolve=>{release=()=>resolve(result);});
  });
  try {
    const res=await generate.POST(post("/api/generate",first));
    expect(res.status).toBe(202);
    const {job}=await res.json();
    await vi.waitFor(()=>expect(spy).toHaveBeenCalledTimes(1));
    // Keep the independently priced second quote to test a real start, not merely the expired-key refusal.
    agentGlobals().jobs.clear();agentGlobals().recovered=false;
    const quotes=(globalThis as Record<symbol, {slots:Set<string>}>)[Symbol.for("stash.gen-approvals")]!;
    quotes.slots.clear();
    recoverOpenJobs(scope);
    await vi.waitFor(()=>expect(release).toBeDefined());
    const refused=await generate.POST(post("/api/generate",second));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("already being made");
    release();
    await settleJobs();
    expect(agentStore(scope).getJob(job.id)?.status).toBe("success");
    expect(quotes.slots.size).toBe(0);
    expect((await generate.POST(post("/api/generate",second))).status).toBe(202);
    await settleJobs();
  } finally { release?.(); await settleJobs(); spy.mockRestore(); }
});

it("F8: an unmigrated database refuses POST before estimating or reserving", async () => {
  const scope=fixtureScope(), db=getIdentityStore().db, store=agentStore(scope);
  const body=await withApproval({mode:"generate",prompt:"migration required",maxCredits:1});
  const day=(await import("@/agent-server/costs")).localDay(), before=store.spentOn(day);
  const estimate=vi.spyOn(mockProvider,"estimate"), submit=vi.spyOn(mockProvider,"submit"), follow=vi.spyOn(mockProvider,"follow");
  db.exec("ALTER TABLE generation_follow RENAME TO generation_follow_test_backup");
  try {
    const res=await generate.POST(post("/api/generate",body));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/migrate\.mjs --phase generation-follow --apply.*Nothing was spent/);
    expect(store.spentOn(day)).toBe(before);
    expect(estimate).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(follow).not.toHaveBeenCalled();
  } finally {
    db.exec("ALTER TABLE generation_follow_test_backup RENAME TO generation_follow");
    vi.restoreAllMocks();
  }
});

it("returns an internal error when the generation follow check fails for another reason", async () => {
  const body=await withApproval({mode:"generate",prompt:"database check failed",maxCredits:1});
  const check=vi.spyOn(AgentStore.prototype,"requireGenerationFollow").mockImplementationOnce(()=>{
    throw new Error("database disk image is malformed");
  });
  try {
    const res=await generate.POST(post("/api/generate",body));
    expect(check).toHaveBeenCalledOnce();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({error:"internal error",code:"internal"});
  } finally { check.mockRestore(); }
});
