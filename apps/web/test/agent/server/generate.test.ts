// @vitest-environment node
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GenEstimateResponseSchema, GenJobResponseSchema, StashItemSchema, type GenJob } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("generate");
const { dataHome, getStore, registeredUpload } = await import("@stash/data");
const { listItemNodes, LOCAL, remove } = await import("@stash/doc");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const chat = await import("@/app/api/agent/chat/route");
const convs = await import("@/app/api/agent/conversations/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { nameFromPrompt, recoverOpenJobs } = await import("@/agent-server/jobs");
const { localDay } = await import("@/agent-server/costs");

let sync: Awaited<ReturnType<typeof startTestSync>>;
beforeAll(async () => { sync = await startTestSync({ dbPath: join(dir, "canvas.db") }); fixtureScope("gen-a", "gen-b"); process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`; }, 35_000);
beforeEach(() => { process.env.STASH_GEN_DAILY_CAP = "20"; delete process.env.STASH_MOCK_GEN_FAIL; delete process.env.STASH_MOCK_GEN_DELAY_MS; });
afterAll(async () => { await settleJobs(); await sync.stop(); rmSync(dir, { recursive: true, force: true }); });

const start = async (body: Record<string, unknown>) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 1, ...body })));
  return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string; estimate?: unknown } };
};
const getJob = async (id: string) => GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;
const nodesOf = (canvasId: string) => withFixtureDoc(sync.hocuspocus, canvasId, listItemNodes);
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const libraryPicks = () => {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items = (Array.isArray(raw) ? raw : raw.items) as { id: string; kind: string; file?: string | null; remote?: string | null }[];
  return { local: items.find((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? ""))!.id, remote: items.find((i) => i.kind === "image" && !i.file && i.remote)!.id };
};

describe("generation jobs, caller checks & nameFromPrompt", () => {
  it("completes placeholders, handles removed placeholder, remixes local/refuses remote, enforces cap/refund/startup/validation", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "700";
    const rmRun = await start({ canvas: { canvasId: "gen-a" } });
    expect(rmRun.status).toBe(202);
    await withFixtureDoc(sync.hocuspocus, "gen-a", (doc) => remove(doc, [rmRun.body.job!.nodeId!], LOCAL));
    await settleJobs();
    expect(await getJob(rmRun.body.job!.id)).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringContaining("placeholder") } });
    expect(getStore(fixtureScope()).getItem(rmRun.body.job!.itemId)).toBeTruthy();

    process.env.STASH_MOCK_GEN_DELAY_MS = "200";
    const okRun = await start({ canvas: { canvasId: "gen-a", x: 100, y: 200 } });
    const job = okRun.body.job!;
    expect(job).toMatchObject({ status: "initiated", provider: "mock", requestedBy: "user", credits: 1 });
    expect((await nodesOf("gen-a")).find((n) => n.id === job.nodeId)).toMatchObject({ genJobId: job.id, left: 100, top: 200, itemId: job.itemId });
    await settleJobs();
    expect((await getJob(job.id)).status).toBe("success");
    const item = StashItemSchema.parse(getStore(fixtureScope()).getItem(job.itemId));
    if (item.kind !== "image" || item.payload.media.root !== "store") throw new Error("missing upload");
    expect([registeredUpload(getStore(fixtureScope()), item.payload.media.path), existsSync(join(dir, "store", "workspaces", "personal", item.payload.media.path)), item.rights.commercialUse]).toEqual([true, true, true]);
    expect(item.provenance.generation).toMatchObject({ jobId: job.id, mode: "generate", provider: "mock", prompt: "a red chair on grass", sourceItemIds: [] });
    const after = (await nodesOf("gen-a")).find((n) => n.id === job.nodeId)!;
    expect([after.genStatus ?? null, after.genJobId ?? null, after.left, after.top]).toEqual([null, null, 100, 200]);
    expect(after.cache?.cover).toMatch(/^\/media\/store\//);
    delete process.env.STASH_MOCK_GEN_DELAY_MS;

    const picks = libraryPicks();
    const remix = await start({ mode: "remix", prompt: "make it blue", sources: [{ itemId: picks.local }] });
    expect(remix.status).toBe(202);
    await settleJobs();
    expect(getStore(fixtureScope()).getItem(remix.body.job!.itemId)!.provenance.generation?.sourceItemIds).toEqual([picks.local]);
    const b0 = spent();
    expect(await start({ mode: "remix", prompt: "blue", sources: [{ itemId: picks.remote }] })).toMatchObject({ status: 422, body: { code: "source_not_image" } });
    expect((await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "x", sources: [{ itemId: picks.remote }] }))).status).toBe(422);
    expect((await start({ mode: "remix", prompt: "x", sources: [{ itemId: "no-such-item" }] })).body.code).toBe("source_not_found");
    expect(GenEstimateResponseSchema.parse(await (await estimate.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a cat" }))).json()).estimate).toMatchObject({ provider: "mock", credits: 1, dailyCap: 20, allowed: true, sendsMedia: [] });
    expect(await start({ maxCredits: 0 })).toMatchObject({ status: 409, body: { code: "estimate_changed" } });
    const { key: _k, ...approved } = (await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 1 })).approved as Record<string, unknown>;
    expect(await start({ maxCredits: 0, approved })).toMatchObject({ status: 409, body: { code: "estimate_changed", estimate: { credits: 1 } } });
    expect(spent()).toBe(b0);

    const used = spent();
    process.env.STASH_GEN_DAILY_CAP = String(used + 1);
    process.env.STASH_MOCK_GEN_FAIL = "provider_error";
    const failing = await start({ canvas: { canvasId: "gen-b" } });
    expect(spent()).toBe(used + 1);
    await settleJobs();
    expect(await getJob(failing.body.job!.id)).toMatchObject({ status: "failure", errorCode: "provider_error" });
    expect(spent()).toBe(used);
    expect((await nodesOf("gen-b")).find((n) => n.id === failing.body.job!.nodeId)).toMatchObject({ genStatus: "failure", genError: "provider_error" });
    delete process.env.STASH_MOCK_GEN_FAIL;
    expect((await start({})).status).toBe(202);
    expect(await start({})).toMatchObject({ status: 402, body: { code: "cap_exceeded" } });
    await settleJobs();

    const store = agentStore(fixtureScope()), day = localDay(new Date()), bRec = spent(), now = new Date().toISOString();
    const base = { mode: "generate" as const, prompt: "p", sources: [], provider: "mock" as const, model: "mock-image-1", credits: 1, canvasId: null, nodeId: null, errorCode: null, requestedBy: "user", createdAt: now, updatedAt: now };
    const a = `g_${"1".repeat(32)}`, b = `g_${"2".repeat(32)}`;
    store.putJob({ ...base, id: a, itemId: `u_${"1".repeat(32)}`, status: "initiated" });
    store.putJob({ ...base, id: b, itemId: `u_${"2".repeat(32)}`, status: "in_progress" });
    store.reserveSpend(a, "mock", 1, day, 1000); store.reserveSpend(b, "mock", 1, day, 1000);
    agentGlobals().recovered = false; recoverOpenJobs(fixtureScope());
    expect([spent(), store.getJob(a)?.status, store.getJob(b)?.status]).toEqual([bRec + 1, "failure", "failure"]);

    for (const h of ["nope", "r_" + "0".repeat(32)]) expect((await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "x", maxCredits: 1 }), { "x-stash-agent-run": h }))).status).toBe(403);
    expect((await start({ canvas: { canvasId: "../etc" } })).status).toBe(400);
    expect((await jobRoute.GET(new Request(`${BASE}/api/generate/g_x`), { params: Promise.resolve({ jobId: "g_x" }) })).status).toBe(404);
    expect([nameFromPrompt("turn this into a warm sunset gradient poster"), nameFromPrompt("a photo of supercalifragilisticexpialidocious extraordinarily magnificent words"), nameFromPrompt("!!!")]).toEqual(["Turn this into a warm sunset", "Supercalifragilisticexpialidocious", "Generated image"]);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Handler = (req: Request, ctx?: any) => Promise<Response>;
  it.each<[string, string, Handler]>([
    ["POST", "/api/agent/chat", chat.POST], ["GET", "/api/agent/conversations?scope=library", convs.GET],
    ["GET", "/api/agent/conversations/c_1", conv.GET], ["DELETE", "/api/agent/conversations/c_1", conv.DELETE],
    ["POST", "/api/generate", generate.POST], ["POST", "/api/generate/estimate", estimate.POST], ["GET", "/api/generate/g_1", jobRoute.GET],
  ])("%s %s answers 403 to a foreign Host or Origin", async (method, path, handler) => {
    const body = method === "POST" ? JSON.stringify({ mode: "generate", prompt: "x", maxCredits: 1 }) : undefined;
    const params = Promise.resolve({ id: "c_1", jobId: "g_1" });
    expect((await handler(new Request(`http://evil.example${path}`, { method, body, headers: { host: "evil.example" } }), { params })).status).toBe(403);
    expect((await handler(new Request(BASE + path, { method, body, headers: { origin: "https://evil.example" } }), { params })).status).toBe(403);
  });
});
