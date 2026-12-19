// @vitest-environment node
import type { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("generate-restart");
const { AgentStore, getIdentityStore, getStore } = await import("@stash/data");
const { createFrame, frameChildren, listItemNodes, LOCAL } = await import("@stash/doc");
const { mockProvider } = await import("@/agent-server/providers/mock");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { recoverOpenJobs } = await import("@/agent-server/jobs");
const { localDay } = await import("@/agent-server/costs");
const generate = await import("@/app/api/generate/route");
const optionsRoute = await import("@/app/api/generate/options/route");
let sync: Awaited<ReturnType<typeof startTestSync>>;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  fixtureScope("restart", "restart-frame", "restart-slot");
  process.env.STASH_GEN_DAILY_CAP = "100"; process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
}, 35_000);
afterAll(async () => { await settleJobs(); await sync.stop(); rmSync(dir, { recursive: true, force: true }); });

const spendOf = (jobId: string) => getIdentityStore().db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").all(jobId).map((r) => (r as { credits: number }).credits);
const loseFollowers = () => { agentGlobals().jobs.clear(); agentGlobals().recovered = false; Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals")); };

async function heldJob(canvasId?: string) {
  const actual = mockProvider.follow;
  let held!: { resolve: () => void; reject: (e: Error) => void };
  const spy = vi.spyOn(mockProvider, "follow").mockImplementationOnce(async (id, input) => { const r = await actual(id, input); return new Promise((resolve, reject) => { held = { resolve: () => resolve(r), reject }; }); });
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "held restart proof", maxCredits: 1, ...(canvasId ? { canvas: { canvasId } } : {}) })));
  expect(res.status).toBe(202);
  const { job } = await res.json();
  await vi.waitFor(() => expect(held).toBeDefined());
  const original = agentGlobals().jobs.get(job.id)!; spy.mockRestore();
  return { job, release: () => held.resolve(), reject: held.reject, original };
}

it("resumes accepted jobs, handles interrupted submit, post-frame crash window, and recovered provider failure", async () => {
  const scope = fixtureScope(), store = agentStore(scope);
  const blocked = vi.spyOn(mockProvider, "follow").mockImplementationOnce(() => new Promise(() => {})), create = vi.spyOn(mockProvider, "submit");
  try {
    const { job } = await (await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "restart proof", maxCredits: 1, canvas: { canvasId: "restart" } })))).json();
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
    expect(store.getJob(job.id)?.providerJobId).toMatch(/^mock:/);
    loseFollowers(); recoverOpenJobs(scope); agentGlobals().recovered = false; recoverOpenJobs(scope); await settleJobs();
    const nodes = await withFixtureDoc(sync.hocuspocus, "restart", listItemNodes);
    expect([store.getJob(job.id)?.status, create.mock.calls.length, blocked.mock.calls.length, nodes.filter((n) => n.itemId === job.itemId).map((n) => [n.id, n.genStatus ?? null]), spendOf(job.id)]).toEqual(["success", 1, 2, [[job.nodeId, null]], [1]]);
  } finally { agentGlobals().jobs.clear(); vi.restoreAllMocks(); }

  const sub = vi.spyOn(mockProvider, "submit").mockImplementationOnce(() => new Promise(() => {}));
  try {
    const body = await withApproval({ mode: "generate", prompt: "unknown submit", maxCredits: 1 }), { job } = await (await generate.POST(post("/api/generate", body))).json();
    await vi.waitFor(() => expect(sub).toHaveBeenCalledTimes(1));
    expect(store.getJob(job.id)?.providerJobId).toBeUndefined();
    loseFollowers(); recoverOpenJobs(scope); await settleJobs();
    expect([store.getJob(job.id), (await (await generate.POST(post("/api/generate", body))).json()).job, spendOf(job.id)]).toEqual([expect.objectContaining({ status: "failure", outcome: "unknown" }), expect.objectContaining({ id: job.id, status: "failure", outcome: "unknown" }), [1]]);
  } finally { agentGlobals().jobs.clear(); vi.restoreAllMocks(); }

  const frameId = await withFixtureDoc(sync.hocuspocus, "restart-frame", (doc) => createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 512, height: 512 }, LOCAL));
  const c2 = vi.spyOn(mockProvider, "submit"), f2 = vi.spyOn(mockProvider, "follow");
  try {
    const { job } = await (await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "frame restart", maxCredits: 1, canvas: { canvasId: "restart-frame", frameId } })))).json();
    await settleJobs();
    const done = store.getJob(job.id)!, item = getStore(scope).getItem(done.itemId);
    store.putJob({ ...done, status: "in_progress", landing: undefined });
    agentGlobals().recovered = false; recoverOpenJobs(scope); agentGlobals().recovered = false; recoverOpenJobs(scope); await settleJobs();
    expect(store.getJob(job.id)).toMatchObject({ status: "success", landing: done.landing });
    expect([(await withFixtureDoc(sync.hocuspocus, "restart-frame", (d) => frameChildren(d, frameId))).filter((n) => n.type === "layer" && n.itemId === job.itemId).map((n) => n.id), getStore(scope).getItem(done.itemId), c2.mock.calls.length, f2.mock.calls.length, spendOf(job.id)]).toEqual([[done.landing!.layerId], item, 1, 1, [1]]);
  } finally { vi.restoreAllMocks(); }

  const b3 = vi.spyOn(mockProvider, "follow").mockImplementationOnce(() => new Promise(() => {}));
  process.env.STASH_MOCK_GEN_FAIL = "provider_error";
  try {
    const { job } = await (await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "failed after restart", maxCredits: 1 })))).json();
    await vi.waitFor(() => expect(b3).toHaveBeenCalledTimes(1));
    delete process.env.STASH_MOCK_GEN_FAIL; agentGlobals().jobs.clear(); agentGlobals().recovered = false; recoverOpenJobs(scope); await settleJobs();
    expect([store.getJob(job.id), spendOf(job.id)]).toEqual([expect.objectContaining({ status: "failure", errorCode: "provider_error" }), []]);
  } finally { delete process.env.STASH_MOCK_GEN_FAIL; agentGlobals().jobs.clear(); vi.restoreAllMocks(); }
}, 30_000);

it("F1/F2/F3/F5/F7/S4/F8: isolates bad follow context/reads, racing followers, startup/options recovery, deadlines, frame slots, and schema checks", async () => {
  const scope = fixtureScope(), store = agentStore(scope), db = getIdentityStore().db;
  const missing = await heldJob(), invalid = await heldJob(), good = await heldJob();
  db.prepare("DELETE FROM generation_follow WHERE job_id=?").run(missing.job.id);
  db.prepare("UPDATE generation_follow SET context_json='{}' WHERE job_id=?").run(invalid.job.id);
  loseFollowers(); expect(() => recoverOpenJobs(scope)).not.toThrow(); await settleJobs();
  for (const id of [missing.job.id, invalid.job.id]) expect([store.getJob(id)?.status, store.getJob(id)?.outcome, spendOf(id)]).toEqual(["failure", "unknown", [1]]);
  expect(store.getJob(good.job.id)?.status).toBe("success");

  const f2 = await heldJob(); loseFollowers();
  const readSpy = vi.spyOn(AgentStore.prototype, "getJob").mockImplementation(() => { throw new Error("read failure"); });
  try { recoverOpenJobs(scope); await expect(agentGlobals().jobs.get(f2.job.id)!).resolves.toBeUndefined(); expect(agentGlobals().jobs.has(f2.job.id)).toBe(false); }
  finally { readSpy.mockRestore(); agentGlobals().recovered = false; recoverOpenJobs(scope); await settleJobs(); }

  const f3a = await heldJob(); loseFollowers(); recoverOpenJobs(scope); await settleJobs();
  f3a.reject(new Error("late failure")); await f3a.original;
  expect([store.getJob(f3a.job.id)?.status, spendOf(f3a.job.id)]).toEqual(["success", [1]]);

  const f3b = await heldJob("restart"); loseFollowers(); recoverOpenJobs(scope); await settleJobs();
  const beforeItem = getStore(scope).getItem(f3b.job.itemId); f3b.release(); await f3b.original;
  expect([getStore(scope).getItem(f3b.job.itemId), spendOf(f3b.job.id), (await withFixtureDoc(sync.hocuspocus, "restart", listItemNodes)).filter((n) => n.itemId === f3b.job.itemId).map((n) => n.id)]).toEqual([beforeItem, [1], [f3b.job.nodeId]]);

  const f5a = await heldJob("restart"); loseFollowers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs"); vi.stubEnv("NEXT_PHASE", undefined);
  const sKey = Symbol.for("stash.agent.startup"), g = globalThis as Record<symbol, unknown>, evs = ["exit", "SIGTERM", "SIGINT"] as const, em = process as unknown as EventEmitter, beforeL = evs.map((e) => new Set(em.listeners(e)));
  delete g[sKey];
  try { await (await import("@/instrumentation")).register(); await settleJobs(); expect(store.getJob(f5a.job.id)?.status).toBe("success"); }
  finally { for (const [i, e] of evs.entries()) for (const fn of em.listeners(e)) if (!beforeL[i]!.has(fn)) em.removeListener(e, fn as () => void); delete g[sKey]; vi.unstubAllEnvs(); }

  const f5b = await heldJob(); store.putJob({ ...store.getJob(f5b.job.id)!, status: "initiated", providerJobId: undefined }); loseFollowers();
  const spentBefore = store.spentOn(localDay()), optRes = await optionsRoute.GET(new Request(`${BASE}/api/generate/options`));
  expect([optRes.status, (await optRes.json()).cap.spentToday, store.getJob(f5b.job.id)]).toEqual([200, spentBefore - 1, expect.objectContaining({ status: "failure", outcome: "unknown" })]);

  const f7 = await heldJob(); store.putJob({ ...store.getJob(f7.job.id)!, createdAt: new Date(Date.now() - 8 * 60_000).toISOString() }); loseFollowers();
  const fSpy = vi.spyOn(mockProvider, "follow"), sSpy = vi.spyOn(mockProvider, "submit");
  try { recoverOpenJobs(scope); await settleJobs(); expect([store.getJob(f7.job.id), fSpy.mock.calls.length, sSpy.mock.calls.length, spendOf(f7.job.id)]).toEqual([expect.objectContaining({ status: "failure", errorCode: "provider_timeout" }), 0, 0, [1]]); } finally { vi.restoreAllMocks(); }

  const slotFrame = await withFixtureDoc(sync.hocuspocus, "restart-slot", (doc) => createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 512, height: 512 }, LOCAL));
  const sBody = { mode: "generate", prompt: "frame slot", maxCredits: 1, canvas: { canvasId: "restart-slot", frameId: slotFrame } };
  const first = await withApproval(sBody), second = await withApproval({ ...sBody, prompt: "second frame job" });
  let release!: () => void; const actual = mockProvider.follow;
  const slSpy = vi.spyOn(mockProvider, "follow").mockImplementationOnce(() => new Promise(() => {})).mockImplementationOnce(async (id, input) => { const r = await actual(id, input); return new Promise((res) => { release = () => res(r); }); });
  try {
    const { job } = await (await generate.POST(post("/api/generate", first))).json();
    await vi.waitFor(() => expect(slSpy).toHaveBeenCalledTimes(1));
    agentGlobals().jobs.clear(); agentGlobals().recovered = false;
    const quotes = (globalThis as Record<symbol, { slots: Set<string> }>)[Symbol.for("stash.gen-approvals")]!;
    quotes.slots.clear(); recoverOpenJobs(scope); await vi.waitFor(() => expect(release).toBeDefined());
    expect((await generate.POST(post("/api/generate", second))).status).toBe(409);
    release(); await settleJobs();
    expect([store.getJob(job.id)?.status, quotes.slots.size, (await generate.POST(post("/api/generate", second))).status]).toEqual(["success", 0, 202]);
    await settleJobs();
  } finally { release?.(); await settleJobs(); slSpy.mockRestore(); }

  const f8Body = await withApproval({ mode: "generate", prompt: "migration required", maxCredits: 1 }), day = localDay(), b8 = store.spentOn(day);
  db.exec("ALTER TABLE generation_follow RENAME TO generation_follow_test_backup");
  try { const r = await generate.POST(post("/api/generate", f8Body)); expect([r.status, (await r.json()).error, store.spentOn(day)]).toEqual([503, expect.stringMatching(/migrate\.mjs --phase generation-follow --apply.*Nothing was spent/), b8]); }
  finally { db.exec("ALTER TABLE generation_follow_test_backup RENAME TO generation_follow"); }

  const chk = vi.spyOn(AgentStore.prototype, "requireGenerationFollow").mockImplementationOnce(() => { throw new Error("malformed"); });
  try { const r = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "db err", maxCredits: 1 }))); expect([r.status, await r.json()]).toEqual([500, { error: "internal error", code: "internal" }]); } finally { chk.mockRestore(); }
}, 30_000);
