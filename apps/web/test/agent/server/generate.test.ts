import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * POST /api/generate, /api/generate/estimate, GET /api/generate/:jobId with the mock provider (spends nothing):
 * a job initiated -> success with a saved item and provenance.generation, its canvas placeholder completed in place
 * over a real sync server, 402 at the daily cap, refunds on failure, 409 estimate_changed, remote remix sources
 * refused, and 403 for a foreign caller on every agent route.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GenEstimateResponseSchema, GenJobResponseSchema, StashItemSchema, type GenJob } from "@stash/schema";
import { BASE, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("generate");
const { dataHome, getStore, registeredUpload } = await import("@stash/data");
const { listItemNodes, remove, LOCAL } = await import("@stash/doc");
const { startSyncServer } = await import("../../../../sync/src/server");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const chat = await import("@/app/api/agent/chat/route");
const convs = await import("@/app/api/agent/conversations/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { settleJobs, agentStore, agentGlobals } = await import("@/agent-server/state");
const { recoverOpenJobs } = await import("@/agent-server/jobs");
const { localDay } = await import("@/agent-server/costs");

let sync: Awaited<ReturnType<typeof startSyncServer>>;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  fixtureScope("gen-a","gen-b");
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
},35000); // Allow bounded isolated-port acquisition.

beforeEach(() => {
  process.env.STASH_GEN_DAILY_CAP = "20";
  delete process.env.STASH_MOCK_GEN_FAIL;
  delete process.env.STASH_MOCK_GEN_DELAY_MS;
});

afterAll(async () => {
  await settleJobs();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

const start = async (body: Record<string, unknown>) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 1, ...body })));
  return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string; estimate?: unknown } };
};
const getJob = async (id: string) => GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;
const nodesOf = (canvasId: string) => withFixtureDoc(sync.hocuspocus, canvasId, (doc) => listItemNodes(doc));
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));

/** Library items picked from the read-only catalog file: one local jpeg/png image, one remote-only image. */
function libraryPicks() {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items: { id: string; kind: string; file?: string | null; remote?: string | null }[] = Array.isArray(raw) ? raw : raw.items;
  const local = items.find((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? ""));
  const remote = items.find((i) => i.kind === "image" && !i.file && i.remote);
  if (!local || !remote) throw new Error("the data home needs a local and a remote-only image item");
  return { local: local.id, remote: remote.id };
}

describe("generation jobs (mock provider)", () => {
  it("audit 12: a removed free-canvas placeholder leaves the result saved but unplaced", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "700";
    const { status, body } = await start({ canvas: { canvasId: "gen-a" } });
    expect(status).toBe(202);
    const job = body.job!;
    await withFixtureDoc(sync.hocuspocus, "gen-a", (doc) => remove(doc, [job.nodeId!], LOCAL));
    await settleJobs();
    expect(await getJob(job.id)).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringContaining("placeholder") } });
    expect(getStore(fixtureScope()).getItem(job.itemId)).toBeTruthy();
  });

  it("runs initiated -> success, saves an image item with provenance.generation, and completes the placeholder in place", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "200";
    const { status, body } = await start({ canvas: { canvasId: "gen-a", x: 100, y: 200 } });
    expect(status).toBe(202);
    const job = body.job!;
    expect(job).toMatchObject({ status: "initiated", provider: "mock", requestedBy: "user", credits: 1 });
    expect(job.id).toMatch(/^g_[0-9a-f]{32}$/);

    // The placeholder is on the shared doc before the provider answers.
    const before = (await nodesOf("gen-a")).find((n) => n.id === job.nodeId)!;
    expect(before).toMatchObject({ genJobId: job.id, left: 100, top: 200, itemId: job.itemId });
    expect(["initiated", "in_progress"]).toContain(before.genStatus);

    await settleJobs();
    const done = await getJob(job.id);
    expect(done.status).toBe("success");
    const item = StashItemSchema.parse(getStore(fixtureScope()).getItem(job.itemId!));
    expect(item.kind).toBe("image");
    if(item.kind!=="image" || item.payload.media.root!=="store") throw new Error("missing registered upload");
    expect(registeredUpload(getStore(fixtureScope()),item.payload.media.path)).toBe(true);
    expect(existsSync(join(dir,"store","workspaces","personal",item.payload.media.path))).toBe(true);
    expect(item.provenance.generation).toMatchObject({ jobId: job.id, mode: "generate", provider: "mock", prompt: "a red chair on grass", sourceItemIds: [] });
    expect(item.rights.commercialUse).toBe(true);

    const nodes = await nodesOf("gen-a");
    expect(nodes.filter((n) => n.itemId === job.itemId)).toHaveLength(1);
    const after = nodes.find((n) => n.id === job.nodeId)!;
    expect(after.genStatus ?? null).toBeNull();
    expect(after.genJobId ?? null).toBeNull();
    expect(after.cache?.cover).toMatch(/^\/media\/store\//);
    expect(after.left).toBe(100);
    expect(after.top).toBe(200);
  });

  it("remixes a local library image and refuses a remote source", async () => {
    const picks = libraryPicks();
    const ok = await start({ mode: "remix", prompt: "make it blue", sources: [{ itemId: picks.local }] });
    expect(ok.status).toBe(202);
    await settleJobs();
    const item = getStore(fixtureScope()).getItem(ok.body.job!.itemId!)!;
    expect(item.provenance.generation?.sourceItemIds).toEqual([picks.local]);

    const before = spent();
    const remote = await start({ mode: "remix", prompt: "make it blue", sources: [{ itemId: picks.remote }] });
    expect(remote.status).toBe(422);
    expect(remote.body.code).toBe("source_not_image");
    const est = await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "x", sources: [{ itemId: picks.remote }] }));
    expect(est.status).toBe(422);
    const missing = await start({ mode: "remix", prompt: "x", sources: [{ itemId: "no-such-item" }] });
    expect(missing.body.code).toBe("source_not_found");
    expect(spent()).toBe(before);
  });

  it("estimates without spending and answers 409 estimate_changed when maxCredits is below it", async () => {
    const before = spent();
    const est = GenEstimateResponseSchema.parse(await (await estimate.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a cat" }))).json()).estimate;
    expect(est).toMatchObject({ provider: "mock", credits: 1, dailyCap: 20, allowed: true, sendsMedia: [] });
    // A keyed Run is held to its quote before anything is priced again (fix batch 1, B-01): 409, no fresh price.
    const keyed = await start({ maxCredits: 0 });
    expect(keyed.status).toBe(409);
    expect(keyed.body.code).toBe("estimate_changed");
    // A keyless Run (no frame) is priced again, and its 409 carries the fresh price.
    const { key: _k, ...approved } = (await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 1 })).approved as Record<string, unknown>;
    const changed = await start({ maxCredits: 0, approved });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe("estimate_changed");
    expect(changed.body.estimate).toMatchObject({ credits: 1 });
    expect(spent()).toBe(before);
  });

  it("answers 402 at the daily cap and refunds a failed job", async () => {
    await settleJobs();
    const used = spent();
    process.env.STASH_GEN_DAILY_CAP = String(used + 1);
    process.env.STASH_MOCK_GEN_FAIL = "provider_error";
    const failing = await start({ canvas: { canvasId: "gen-b" } });
    expect(failing.status).toBe(202);
    expect(spent()).toBe(used + 1); // reserved while it runs
    await settleJobs();
    const failed = await getJob(failing.body.job!.id);
    expect(failed).toMatchObject({ status: "failure", errorCode: "provider_error" });
    expect(spent()).toBe(used); // refunded
    expect(getStore(fixtureScope()).getItem(failing.body.job!.itemId!)).toBeNull();
    const node = (await nodesOf("gen-b")).find((n) => n.id === failing.body.job!.nodeId)!;
    expect(node).toMatchObject({ genStatus: "failure", genError: "provider_error" });

    delete process.env.STASH_MOCK_GEN_FAIL;
    const first = await start({});
    expect(first.status).toBe(202);
    const capped = await start({});
    expect(capped.status).toBe(402);
    expect(capped.body.code).toBe("cap_exceeded");
    await settleJobs();
    expect(spent()).toBe(used + 1);
  });

  it("at start-up refunds jobs that never reached the provider and keeps the charge of in_progress ones (audit #22)", async () => {
    await settleJobs();
    const store = agentStore(fixtureScope());
    const day = localDay(new Date());
    const before = spent();
    const now = new Date().toISOString();
    const base = { mode: "generate" as const, prompt: "p", sources: [], provider: "mock" as const, model: "mock-image-1", credits: 1, canvasId: null, nodeId: null, errorCode: null, requestedBy: "user", createdAt: now, updatedAt: now };
    const a = `g_${"1".repeat(32)}`;
    const b = `g_${"2".repeat(32)}`;
    store.putJob({ ...base, id: a, itemId: `u_${"1".repeat(32)}`, status: "initiated" as const });
    store.putJob({ ...base, id: b, itemId: `u_${"2".repeat(32)}`, status: "in_progress" as const });
    expect(store.reserveSpend(a, "mock", 1, day, 1000)).toBe(true);
    expect(store.reserveSpend(b, "mock", 1, day, 1000)).toBe(true);
    agentGlobals().recovered = false;
    recoverOpenJobs(fixtureScope());
    expect(spent()).toBe(before + 1);
    expect(store.getJob(a)?.status).toBe("failure");
    expect(store.getJob(b)?.status).toBe("failure");
  });

  it("refuses malformed run ids, runs that are not live, bad canvas ids and unknown jobs", async () => {
    const bad = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "x", maxCredits: 1 }), { "x-stash-agent-run": "nope" }));
    expect(bad.status).toBe(403);
    const gone = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "x", maxCredits: 1 }), { "x-stash-agent-run": "r_" + "0".repeat(32) }));
    expect(gone.status).toBe(403);
    expect((await start({ canvas: { canvasId: "../etc" } })).status).toBe(400);
    const res = await jobRoute.GET(new Request(`${BASE}/api/generate/g_x`), { params: Promise.resolve({ jobId: "g_x" }) });
    expect(res.status).toBe(404);
  });
});

describe("caller check", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Handler = (req: Request, ctx?: any) => Promise<Response>;
  const routes: [string, string, Handler][] = [
    ["POST", "/api/agent/chat", chat.POST],
    ["GET", "/api/agent/conversations?scope=library", convs.GET],
    ["GET", "/api/agent/conversations/c_1", conv.GET],
    ["DELETE", "/api/agent/conversations/c_1", conv.DELETE],
    ["POST", "/api/generate", generate.POST],
    ["POST", "/api/generate/estimate", estimate.POST],
    ["GET", "/api/generate/g_1", jobRoute.GET],
  ];
  const params = Promise.resolve({ id: "c_1", jobId: "g_1" });
  it.each(routes)("%s %s answers 403 to a foreign Host or Origin", async (method, path, handler) => {
    const body = method === "POST" ? JSON.stringify({ mode: "generate", prompt: "x", maxCredits: 1 }) : undefined;
    const host = await handler(new Request(`http://evil.example${path}`, { method, body, headers: { host: "evil.example" } }), { params });
    expect(host.status).toBe(403);
    const origin = await handler(new Request(BASE + path, { method, body, headers: { origin: "https://evil.example" } }), { params });
    expect(origin.status).toBe(403);
  });
});

describe("nameFromPrompt", () => {
  it("keeps up to six words and stays short", async () => {
    const { nameFromPrompt } = await import("@/agent-server/jobs");
    expect(nameFromPrompt("turn this into a warm sunset gradient poster")).toBe("Turn this into a warm sunset");
    expect(nameFromPrompt("a photo of supercalifragilisticexpialidocious extraordinarily magnificent words")).toBe("Supercalifragilisticexpialidocious");
    expect(nameFromPrompt("!!!")).toBe("Generated image");
  });
});
