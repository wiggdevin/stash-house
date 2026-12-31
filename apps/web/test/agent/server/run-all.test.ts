// @vitest-environment node
import { rmSync } from "node:fs";
import { join } from "node:path";
import type * as Y from "yjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenEstimate, GenEstimateRequest, GenJob } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("runall");
const { getStore } = await import("@stash/data");
const { createFrame, frameChildren, getFrame, joinMake, listItemNodes, LOCAL, setFrameMake } = await import("@stash/doc");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const optionsRoute = await import("@/app/api/generate/options/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { runBody } = await import("@/agent-ui/run-body");
const RunAll = await import("@/agent-ui/run-all");
const { runAll, runAllState, startedJob, stopRunAll, __resetRunAll, RUN_ALL_LIMIT } = RunAll;
const timing = (RunAll as { keyTiming?: Record<string, number> }).keyTiming;

let sync: Awaited<ReturnType<typeof startTestSync>>;
beforeAll(() => void fixtureScope());
beforeEach(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`; __resetRunAll();
  if (timing) Object.assign(timing, { pollMs: 20, backoffMs: 20, maxBackoffMs: 40, retryMs: 20 });
  Object.assign(process.env, { STASH_GEN_DAILY_CAP: "200", STASH_MOCK_GEN_DELAY_MS: "60" });
  delete process.env.STASH_MOCK_GEN_FAIL; delete process.env.STASH_MOCK_GEN_FAIL_MATCH; vi.unstubAllGlobals();
});
afterEach(async () => { vi.unstubAllGlobals(); await settleJobs(); await sync.stop(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const jobCount = () => (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM generation_jobs WHERE workspace_id = :workspace").get() as { n: number }).n;
const onDoc = <T>(canvasId: string, fn: (doc: Y.Doc) => T) => withFixtureDoc(sync.hocuspocus, canvasId, fn);
const MAKE = "m_" + "8".repeat(32), OPTS = { pollMs: 20, retryMs: 20 }, keyPath = (k: string) => `/api/generate/${k}`;
const jobOf = async (res: Response) => ((await res.json()) as { job: GenJob }).job;
const board = (canvasId: string) => onDoc(canvasId, (doc) => Array.from({ length: 8 }, (_, i) => { const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, LOCAL); if (i === 0) setFrameMake(doc, id, MAKE, LOCAL); else joinMake(doc, id, MAKE, i, LOCAL); return id; }));
async function cards(canvasId: string, shots: readonly string[]) {
  const out: { key: string; req: GenEstimateRequest; estimate: GenEstimate }[] = [];
  for (const [i, frameId] of shots.entries()) {
    const req: GenEstimateRequest = { mode: "generate", prompt: `shot ${i + 1}: a wide desert road at dawn`, sources: [], canvas: { canvasId, frameId } };
    const estimate = ((await (await estimateRoute.POST(post("/api/generate/estimate", req))).json()) as { estimate: GenEstimate }).estimate;
    expect(estimate.frame?.id).toBe(frameId); out.push({ key: estimate.approvalKey!, req, estimate });
  }
  return out;
}
function bridge(onPost?: (n: number, init: RequestInit) => void, net: { lose?: (k?: string) => boolean; failGet?: (p: string) => boolean } = {}) {
  const calls: { method: string; path: string; key?: string; cache?: RequestCache; status?: number }[] = [];
  let posts = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).replace(/^https?:\/\/[^/]+/, "").split("?")[0]!, method = (init.method ?? "GET").toUpperCase();
    if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as { approved?: { key?: string } }) : null;
    const call: (typeof calls)[number] = { method, path, key: body?.approved?.key, cache: init.cache }; calls.push(call);
    const req = new Request(BASE + path, { method, headers: init.headers, body: init.body });
    if (method === "POST" && path === "/api/generate") { onPost?.(++posts, init); const res = await generate.POST(req); call.status = res.status; if (net.lose?.(body?.approved?.key)) throw new TypeError("fetch failed"); return res; }
    if (net.failGet?.(path)) throw new TypeError("fetch failed");
    if (method === "GET" && path === "/api/generate/options") return optionsRoute.GET(req);
    const m = /^\/api\/generate\/([^/]+)$/.exec(path);
    return method === "GET" && m ? jobRoute.GET(req, { params: Promise.resolve({ jobId: m[1]! }) }) : Response.json({ error: "not bridged" }, { status: 404 });
  }));
  const starts = () => calls.filter((c) => c.method === "POST" && c.path === "/api/generate");
  return { calls, starts, accepted: () => starts().filter((c) => c.status === 202) };
}

// five batches with their own waits in one test: past the default 5 s on a slow machine
describe("W1-B2 Run all", { timeout: 20_000 }, () => {
  it("R1/R2: runs 8 shots under RUN_ALL_LIMIT concurrency and deduplicates concurrent/repeated Run all", async () => {
    const shots = await board("ra-r1"), set = await cards("ra-r1", shots), sum = set.reduce((n, c) => n + c.estimate.credits, 0), before = { spent: spent(), jobs: jobCount() };
    bridge();
    let peak = 0; const g = agentGlobals() as unknown as { jobs: Map<string, unknown>; starting?: number };
    const t = setInterval(() => (peak = Math.max(peak, g.jobs.size + (g.starting ?? 0))), 2);
    const end = await runAll("turn-r1", set, OPTS); await settleJobs(); clearInterval(t);
    expect([end, jobCount(), spent()]).toEqual([{ phase: "done", summary: "8 placed" }, before.jobs + 8, before.spent + sum]);
    expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(RUN_ALL_LIMIT);
    const jobs = set.map((c) => startedJob(c.key)!);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(8);
    const { kids, roots } = await onDoc("ra-r1", (doc) => ({ kids: shots.map((s) => frameChildren(doc, s)), roots: listItemNodes(doc).filter((n) => jobs.some((j) => j.itemId === n.itemId)) }));
    shots.forEach((s, i) => { expect(jobs[i]).toMatchObject({ frameId: s, approvalKey: set[i]!.key }); expect(kids[i]![0]).toMatchObject({ type: "layer", itemId: jobs[i]!.itemId, width: 1920, height: 1080 }); });
    expect(roots).toEqual([]);

    const s2 = await cards("ra-r2", await board("ra-r2")), b2 = { spent: spent(), jobs: jobCount() }, net2 = bridge();
    await Promise.all([runAll("tab-a", s2, OPTS), runAll("tab-b", s2, OPTS)]); await settleJobs();
    const startsBefore = net2.starts().length;
    expect(await runAll("tab-a", s2, OPTS)).toEqual({ phase: "done", summary: "8 placed" });
    __resetRunAll();
    expect([await runAll("tab-b", s2, OPTS), net2.starts().length, jobCount(), spent()]).toEqual([{ phase: "done", summary: "8 placed" }, startsBefore, b2.jobs + 8, b2.spent + sum]);
  });

  it("R3/R4/R5: handles 1 failing shot, refuses over daily cap, and resumes after mid-batch reload", async () => {
    const s3 = await board("ra-r3"), c3 = await cards("ra-r3", s3), at = await onDoc("ra-r3", (d) => JSON.stringify([getFrame(d, s3[4]!), frameChildren(d, s3[4]!)]));
    process.env.STASH_MOCK_GEN_FAIL = "provider_error"; process.env.STASH_MOCK_GEN_FAIL_MATCH = "shot 5:"; bridge();
    expect(await runAll("turn-r3", c3, OPTS)).toEqual({ phase: "done", summary: "7 placed, 1 failed" }); await settleJobs();
    expect([startedJob(c3[4]!.key), await onDoc("ra-r3", (d) => JSON.stringify([getFrame(d, s3[4]!), frameChildren(d, s3[4]!)]))]).toEqual([expect.objectContaining({ status: "failure", errorCode: "provider_error" }), at]);
    delete process.env.STASH_MOCK_GEN_FAIL; delete process.env.STASH_MOCK_GEN_FAIL_MATCH;

    const c4 = await cards("ra-r4", await board("ra-r4")); process.env.STASH_GEN_DAILY_CAP = String(spent() + 12);
    const b4 = { spent: spent(), jobs: jobCount() }, net4 = bridge();
    expect([await runAll("turn-r4", c4, OPTS), net4.starts(), jobCount(), spent()]).toEqual([{ phase: "refused", message: "8 pictures cost 16 credits; 12 are left today." }, [], b4.jobs, b4.spent]);
    process.env.STASH_GEN_DAILY_CAP = "200";

    const c5 = await cards("ra-r5", await board("ra-r5")), b5 = { spent: spent(), jobs: jobCount() }, page = new AbortController();
    const first = bridge((n) => n === 3 && page.abort());
    await runAll("turn-r5", c5, { ...OPTS, signal: page.signal }); await settleJobs();
    const st = await Promise.all(c5.map(async (c) => ((await (await jobRoute.GET(new Request(`${BASE}/api/generate/${c.key}`), { params: Promise.resolve({ jobId: c.key }) })).json()) as { key: { status: string } }).key.status));
    expect([first.starts().length, st.filter((s) => s === "job").length, st.filter((s) => s === "unused").length]).toEqual([3, 3, 5]);
    __resetRunAll(); const second = bridge();
    expect(await runAll("turn-r5", c5, OPTS)).toEqual({ phase: "done", summary: "8 placed" }); await settleJobs();
    expect([second.starts().length, jobCount(), spent()]).toEqual([5, b5.jobs + 8, b5.spent + c5.reduce((n, c) => n + c.estimate.credits, 0)]);
  });

  it("R6/R8/R9/R10/R11: skips expired/existing/re-priced cards, recovers lost network replies, stops waiting on full slots, and checks no-store options", async () => {
    const c6 = await cards("ra-r6", await board("ra-r6"));
    await estimateRoute.POST(post("/api/generate/estimate", { ...c6[0]!.req, replaces: c6[0]!.key }));
    const ownJob = await jobOf(await generate.POST(post("/api/generate", runBody(c6[1]!.req, c6[1]!.estimate)))); await settleJobs();
    const net6 = bridge();
    expect(await runAll("turn-r6", c6, OPTS)).toEqual({ phase: "done", summary: "7 placed, 1 expired" }); await settleJobs();
    expect([net6.starts().map((c) => c.key).sort(), startedJob(c6[1]!.key)?.id, startedJob(c6[0]!.key)]).toEqual([c6.slice(2).map((c) => c.key).sort(), ownJob.id, undefined]);

    const c8 = await cards("ra-r8", await board("ra-r8")), lost = c8[0]!.key;
    let lostOnce = false, failReads = 0;
    const net8 = bridge(undefined, { lose: (k) => k === lost && !lostOnce && (lostOnce = true), failGet: (p) => lostOnce && p === keyPath(lost) && failReads++ < 2 });
    expect(await runAll("turn-r8", c8, OPTS)).toEqual({ phase: "done", summary: "8 placed" }); await settleJobs();
    expect(failReads).toBeGreaterThanOrEqual(2);
    expect([net8.accepted().length, net8.starts().filter((c) => c.key === lost).length]).toEqual([8, 1]);

    const c9 = await cards("ra-r9", await board("ra-r9"));
    const k1 = ((await (await estimateRoute.POST(post("/api/generate/estimate", { ...c9[0]!.req, replaces: c9[0]!.key }))).json()) as { estimate: GenEstimate }).estimate;
    const theirs = await jobOf(await generate.POST(post("/api/generate", runBody(c9[0]!.req, k1)))), net9 = bridge(), end9 = await runAll("turn-r9", c9, OPTS); await settleJobs();
    expect([net9.accepted().map((c) => c.key).sort(), startedJob(c9[0]!.key)]).toEqual([c9.slice(1).map((c) => c.key).sort(), expect.objectContaining({ id: theirs.id, status: "success" })]);
    expect(end9.phase === "done" && end9.summary).not.toMatch(/made/);

    const c10 = await cards("ra-r10", await board("ra-r10")); process.env.STASH_MOCK_GEN_DELAY_MS = "600";
    for (const c of c10.slice(4)) expect((await generate.POST(post("/api/generate", runBody(c.req, c.estimate)))).status).toBe(202);
    const b10 = { spent: spent(), jobs: jobCount() }, net10 = bridge(), p10 = runAll("turn-r10", c10.slice(0, 4), OPTS);
    await vi.waitFor(() => expect(net10.starts().length).toBeGreaterThanOrEqual(8), { timeout: 1000, interval: 5 });
    expect(runAllState("turn-r10")).toEqual({ phase: "running", total: 4, waiting: 4, stopping: false });
    stopRunAll("turn-r10");
    expect([await p10, jobCount(), spent()]).toEqual([{ phase: "done", summary: "4 not started" }, b10.jobs, b10.spent]); await settleJobs();

    const s11 = await board("ra-r11"), c11 = await cards("ra-r11", s11.slice(0, 1)), other = await cards("ra-r11b", (await board("ra-r11b")).slice(0, 1));
    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const mine = await jobOf(await generate.POST(post("/api/generate", runBody(c11[0]!.req, c11[0]!.estimate))));
    await generate.POST(post("/api/generate", runBody(other[0]!.req, other[0]!.estimate)));
    const loose: GenEstimateRequest = { mode: "generate", prompt: "loose", sources: [], canvas: { canvasId: "ra-r11" } };
    const looseEst = ((await (await estimateRoute.POST(post("/api/generate/estimate", loose))).json()) as { estimate: GenEstimate }).estimate;
    await generate.POST(post("/api/generate", runBody(loose, looseEst)));
    const read = async (q: string) => ((await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options${q}`))).json()) as { open?: GenJob[] }).open;
    expect([(await read("?canvas=ra-r11"))?.map((j) => j.id), await read("?canvas=nowhere"), (await optionsRoute.GET(new Request(`${BASE}/api/generate/options?canvas=${"x".repeat(101)}`))).status]).toEqual([[mine.id], [], 400]);
    await settleJobs(); expect(await read("?canvas=ra-r11")).toEqual([]);

    process.env.STASH_MOCK_GEN_DELAY_MS = "60";
    const net11 = bridge(), two = await cards("ra-r11", s11.slice(1, 3));
    await runAll("turn-r11", two, OPTS); await settleJobs();
    const reads = net11.calls.filter((c) => c.method === "GET" && (c.path === "/api/generate/options" || two.some((t) => c.path === keyPath(t.key))));
    expect(reads.length).toBeGreaterThanOrEqual(3); expect(reads.every((c) => c.cache === "no-store")).toBe(true);
  });
});
