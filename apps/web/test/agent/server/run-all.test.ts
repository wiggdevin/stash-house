import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * W1-B2, Run all. Route level, slow mock, no chat model: eight storyboard shots (1920 x 1080), eight estimates each with
 * its frameId, then the client function the chat's Run all control calls (`runAll`), with the browser's fetch bridged
 * to the real routes in process and a real sync server. Checks R1-R6 of the brief.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import type * as Y from "yjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenEstimate, GenEstimateRequest, GenJob } from "@stash/schema";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("runall");
const { getStore } = await import("@stash/data");
const { createFrame, frameChildren, getFrame, joinMake, listItemNodes, LOCAL, setFrameMake } = await import("@stash/doc");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const optionsRoute = await import("@/app/api/generate/options/route");
const { settleJobs, agentStore, agentGlobals } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { runBody } = await import("@/agent-ui/run-body");
const RunAll = await import("@/agent-ui/run-all");
const { runAll, runAllState, startedJob, stopRunAll, __resetRunAll, RUN_ALL_LIMIT } = RunAll;
/** Fix batch 1 timing knob (absent before it): fast backoff and polls in tests. */
const timing = (RunAll as { keyTiming?: Record<string, number> }).keyTiming;

let sync: Awaited<ReturnType<typeof startTestSync>>;
// Fix batch 1 (WARN 6): the sync server, and the shared test port lease it holds, lives only for one test at a time
// (the canvas db persists between them). Each hold is measured and printed at the end of the file.
const holds: number[] = [];
let since = 0;

beforeAll(() => void fixtureScope());

beforeEach(async () => {
  since = performance.now();
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  __resetRunAll();
  if (timing) Object.assign(timing, { pollMs: 20, backoffMs: 20, maxBackoffMs: 40, retryMs: 20 });
  process.env.STASH_GEN_DAILY_CAP = "200";
  process.env.STASH_MOCK_GEN_DELAY_MS = "60";
  delete process.env.STASH_MOCK_GEN_FAIL;
  delete process.env.STASH_MOCK_GEN_FAIL_MATCH;
  vi.unstubAllGlobals();
}, 35000);

afterEach(async () => {
  vi.unstubAllGlobals();
  await settleJobs();
  await sync.stop();
  holds.push(performance.now() - since);
});

afterAll(() => {
  const ms = holds.map(Math.round);
  console.info(`[lease] run-all.test.ts holds (ms): ${ms.join(", ")}; longest ${Math.max(...ms)}; total ${ms.reduce((a, b) => a + b, 0)}`);
  rmSync(dir, { recursive: true, force: true });
});

const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const jobCount = () => (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM generation_jobs WHERE workspace_id = :workspace").get() as { n: number }).n;
const onDoc = <T>(canvasId: string, fn: (doc: Y.Doc) => T) => withFixtureDoc(sync.hocuspocus, canvasId, fn);
const MAKE = "m_" + "8".repeat(32);

/** Eight storyboard shots (sb-wide, 1920 x 1080) of one make. */
function board(canvasId: string): Promise<string[]> {
  return onDoc(canvasId, (doc) =>
    Array.from({ length: 8 }, (_, i) => {
      const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, LOCAL);
      if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
      else joinMake(doc, id, MAKE, i, LOCAL);
      return id;
    }),
  );
}

/** One estimate per shot, each with its frameId: the cards of one chat turn (key, request, estimate). */
async function cards(canvasId: string, shots: readonly string[]) {
  const out: { key: string; req: GenEstimateRequest; estimate: GenEstimate }[] = [];
  for (const [i, frameId] of shots.entries()) {
    const req: GenEstimateRequest = { mode: "generate", prompt: `shot ${i + 1}: a wide desert road at dawn`, sources: [], canvas: { canvasId, frameId } };
    const res = await estimateRoute.POST(post("/api/generate/estimate", req));
    expect(res.status).toBe(200);
    const estimate = ((await res.json()) as { estimate: GenEstimate }).estimate;
    expect(estimate.frame?.id).toBe(frameId);
    out.push({ key: estimate.approvalKey!, req, estimate });
  }
  return out;
}

/**
 * The browser's fetch, answered by the real routes in process. Records every call; `onPost` sees each start first.
 * `lose`: the start reaches the server and runs, but its answer never reaches the page. `failGet`: that read fails.
 */
function bridge(onPost?: (n: number, init: RequestInit) => void, net: { lose?: (key: string | undefined) => boolean; failGet?: (path: string) => boolean } = {}) {
  const calls: { method: string; path: string; key?: string; cache?: RequestCache; status?: number }[] = [];
  let posts = 0;
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0]!;
    const method = (init.method ?? "GET").toUpperCase();
    if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as { approved?: { key?: string } }) : null;
    const call: (typeof calls)[number] = { method, path, key: body?.approved?.key, cache: init.cache };
    calls.push(call);
    const req = new Request(BASE + path, { method, headers: init.headers, body: init.body });
    if (method === "POST" && path === "/api/generate") {
      onPost?.(++posts, init);
      const res = await generate.POST(req);
      call.status = res.status;
      if (net.lose?.(body?.approved?.key)) throw new TypeError("fetch failed");
      return res;
    }
    if (net.failGet?.(path)) throw new TypeError("fetch failed");
    if (method === "GET" && path === "/api/generate/options") return optionsRoute.GET(req);
    const m = /^\/api\/generate\/([^/]+)$/.exec(path);
    if (method === "GET" && m) return jobRoute.GET(req, { params: Promise.resolve({ jobId: m[1]! }) });
    return Response.json({ error: `not bridged: ${method} ${path}` }, { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  const starts = () => calls.filter((c) => c.method === "POST" && c.path === "/api/generate");
  // Starts the server took (a 429 for a full set of slots claims nothing and is retried).
  return { calls, starts, accepted: () => starts().filter((c) => c.status === 202) };
}

/** Samples how many generations are open on the server (started or starting) until stopped. */
function sampleOpen() {
  let peak = 0;
  const g = agentGlobals() as unknown as { jobs: Map<string, unknown>; starting?: number };
  const t = setInterval(() => (peak = Math.max(peak, g.jobs.size + (g.starting ?? 0))), 2);
  return { stop: () => (clearInterval(t), peak) };
}

const OPTS = { pollMs: 20, retryMs: 20 };
const keyPath = (key: string) => `/api/generate/${key}`;
const jobOf = async (res: Response) => ((await res.json()) as { job: GenJob }).job;

describe("W1-B2 Run all (route level, slow mock)", () => {
  it("R1: one Run all makes eight pictures, each in its own frame, never more than four open, the ledger equals the sum", async () => {
    const shots = await board("ra-r1");
    const set = await cards("ra-r1", shots);
    const sum = set.reduce((n, c) => n + c.estimate.credits, 0);
    expect(sum).toBeGreaterThan(0);
    const before = { spent: spent(), jobs: jobCount() };
    bridge();
    const open = sampleOpen();
    const end = await runAll("turn-r1", set, OPTS);
    await settleJobs();
    const peak = open.stop();
    expect(end).toEqual({ phase: "done", summary: "8 placed" });
    expect(peak).toBeLessThanOrEqual(RUN_ALL_LIMIT);
    expect(peak).toBeGreaterThan(1);
    expect(jobCount()).toBe(before.jobs + 8);
    expect(spent()).toBe(before.spent + sum);
    const jobs = set.map((c) => startedJob(c.key)!);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(8);
    const { kids, roots } = await onDoc("ra-r1", (doc) => ({
      kids: shots.map((s) => frameChildren(doc, s)),
      roots: listItemNodes(doc).filter((n) => jobs.some((j) => j.itemId === n.itemId)),
    }));
    shots.forEach((s, i) => {
      expect(jobs[i]).toMatchObject({ frameId: s, approvalKey: set[i]!.key });
      expect(kids[i]).toHaveLength(1);
      expect(kids[i]![0]).toMatchObject({ type: "layer", itemId: jobs[i]!.itemId, width: 1920, height: 1080 });
    });
    expect(roots).toEqual([]);
  });

  it("R2: a repeated Run all (same tab, and a second client with the same cards, also at the same time) starts nothing new and spends nothing more", async () => {
    const shots = await board("ra-r2");
    const set = await cards("ra-r2", shots);
    const sum = set.reduce((n, c) => n + c.estimate.credits, 0);
    const before = { spent: spent(), jobs: jobCount() };
    const net = bridge();
    // Tab A and tab B press Run all on the same cards at the same moment (each tab has its own page state).
    const a = runAll("tab-a", set, OPTS);
    const b = runAll("tab-b", set, OPTS);
    await Promise.all([a, b]);
    await settleJobs();
    expect(jobCount()).toBe(before.jobs + 8);
    expect(spent()).toBe(before.spent + sum);
    // The same tab clicks again, then a reloaded second client runs the same cards.
    const startsBefore = net.starts().length;
    expect(await runAll("tab-a", set, OPTS)).toEqual({ phase: "done", summary: "8 placed" });
    __resetRunAll();
    expect(await runAll("tab-b", set, OPTS)).toEqual({ phase: "done", summary: "8 placed" });
    await settleJobs();
    expect(net.starts().length).toBe(startsBefore);
    expect(jobCount()).toBe(before.jobs + 8);
    expect(spent()).toBe(before.spent + sum);
  });

  it("R3: one failing job: seven placed, one failed, the failed frame unchanged, and the summary says so", async () => {
    const shots = await board("ra-r3");
    const set = await cards("ra-r3", shots);
    const at = await onDoc("ra-r3", (doc) => JSON.stringify([getFrame(doc, shots[4]!), frameChildren(doc, shots[4]!)]));
    process.env.STASH_MOCK_GEN_FAIL = "provider_error";
    process.env.STASH_MOCK_GEN_FAIL_MATCH = "shot 5:";
    bridge();
    const end = await runAll("turn-r3", set, OPTS);
    await settleJobs();
    expect(end).toEqual({ phase: "done", summary: "7 placed, 1 failed" });
    expect(runAllState("turn-r3")).toEqual(end);
    expect(startedJob(set[4]!.key)).toMatchObject({ status: "failure", errorCode: "provider_error" });
    expect(await onDoc("ra-r3", (doc) => JSON.stringify([getFrame(doc, shots[4]!), frameChildren(doc, shots[4]!)]))).toBe(at);
    const placed = await onDoc("ra-r3", (doc) => shots.filter((s) => frameChildren(doc, s).length === 1).length);
    expect(placed).toBe(7);
  });

  it("R4: a total above what is left of the daily cap starts none, moves no ledger, and says why", async () => {
    const shots = await board("ra-r4");
    const set = await cards("ra-r4", shots);
    const sum = set.reduce((n, c) => n + c.estimate.credits, 0);
    expect(sum).toBe(16);
    // The cards were priced under a cap of 200; the cap read at the click leaves 12.
    process.env.STASH_GEN_DAILY_CAP = String(spent() + 12);
    const before = { spent: spent(), jobs: jobCount() };
    const net = bridge();
    const end = await runAll("turn-r4", set, OPTS);
    expect(end).toEqual({ phase: "refused", message: "8 pictures cost 16 credits; 12 are left today." });
    expect(net.starts()).toEqual([]);
    expect(jobCount()).toBe(before.jobs);
    expect(spent()).toBe(before.spent);
  });

  it("R5: a reload after three starts: three jobs exist, five cards are unused, and a new Run all starts exactly those five", async () => {
    const shots = await board("ra-r5");
    const set = await cards("ra-r5", shots);
    const sum = set.reduce((n, c) => n + c.estimate.credits, 0);
    const before = { spent: spent(), jobs: jobCount() };
    // The page goes away while the third start is on the wire: nothing after it leaves the page.
    const page = new AbortController();
    const first = bridge((n) => n === 3 && page.abort());
    await runAll("turn-r5", set, { ...OPTS, signal: page.signal });
    await settleJobs();
    expect(first.starts()).toHaveLength(3);
    expect(jobCount()).toBe(before.jobs + 3);
    const status = await Promise.all(set.map(async (c) => ((await (await jobRoute.GET(new Request(`${BASE}/api/generate/${c.key}`), { params: Promise.resolve({ jobId: c.key }) })).json()) as { key: { status: string } }).key.status));
    expect(status.filter((s) => s === "job")).toHaveLength(3);
    expect(status.filter((s) => s === "unused")).toHaveLength(5);
    // The reloaded page: new state, the same cards.
    __resetRunAll();
    const second = bridge();
    const end = await runAll("turn-r5", set, OPTS);
    await settleJobs();
    // The three jobs found are finished: the summary says what they are, not "already made" (fix batch 1, BLOCK 2).
    expect(end).toEqual({ phase: "done", summary: "8 placed" });
    expect(new Set(second.starts().map((c) => c.key))).toEqual(new Set(set.filter((_, i) => status[i] === "unused").map((c) => c.key)));
    expect(second.starts()).toHaveLength(5);
    expect(jobCount()).toBe(before.jobs + 8);
    expect(spent()).toBe(before.spent + sum);
  });

  it("R6: a card expired, or with a job, before the click is skipped; the rest run", async () => {
    const shots = await board("ra-r6");
    const set = await cards("ra-r6", shots);
    // Card 1 was priced again in another tab (its key is retired); card 2 was run on its own.
    const again = await estimateRoute.POST(post("/api/generate/estimate", { ...set[0]!.req, replaces: set[0]!.key }));
    expect(again.status).toBe(200);
    const own = await generate.POST(post("/api/generate", runBody(set[1]!.req, set[1]!.estimate)));
    const ownJob = ((await own.json()) as { job: GenJob }).job;
    await settleJobs();
    const before = { spent: spent(), jobs: jobCount() };
    const net = bridge();
    const end = await runAll("turn-r6", set, OPTS);
    await settleJobs();
    expect(end).toEqual({ phase: "done", summary: "7 placed, 1 expired" });
    expect(net.starts().map((c) => c.key).sort()).toEqual(set.slice(2).map((c) => c.key).sort());
    expect(startedJob(set[1]!.key)?.id).toBe(ownJob.id);
    expect(startedJob(set[0]!.key)).toBeUndefined();
    expect(jobCount()).toBe(before.jobs + 6);
    expect(spent()).toBe(before.spent + set.slice(2).reduce((n, c) => n + c.estimate.credits, 0));
  });
  it("R8 (fix batch 1, BLOCK 1): a start whose answer is lost and whose status reads fail is not confirmed, then recovers to its job; nothing runs twice", async () => {
    const shots = await board("ra-r8");
    const set = await cards("ra-r8", shots);
    const sum = set.reduce((n, c) => n + c.estimate.credits, 0);
    const before = { spent: spent(), jobs: jobCount() };
    const lost = set[0]!.key;
    let lostOnce = false;
    let failReads = 0;
    const net = bridge(undefined, {
      lose: (key) => key === lost && !lostOnce && (lostOnce = true),
      // After the lost answer, the first two reads of that key fail too.
      failGet: (path) => lostOnce && path === keyPath(lost) && failReads++ < 2,
    });
    const end = await runAll("turn-r8", set, OPTS);
    await settleJobs();
    expect(failReads).toBeGreaterThanOrEqual(2);
    expect(net.accepted()).toHaveLength(8);
    expect(net.starts().filter((c) => c.key === lost)).toHaveLength(1);
    expect(startedJob(lost)).toMatchObject({ approvalKey: lost, frameId: shots[0] });
    await vi.waitFor(() => expect(runAllState("turn-r8")).toEqual({ phase: "done", summary: "8 placed" }));
    expect(end).toEqual({ phase: "done", summary: "8 placed" });
    expect(jobCount()).toBe(before.jobs + 8);
    expect(spent()).toBe(before.spent + sum);
  });

  it("R9 (fix batch 1, BLOCK 2): a card another tab priced again and ran shows that job; Run all does not run it and never says already made", async () => {
    const shots = await board("ra-r9");
    const set = await cards("ra-r9", shots);
    // Tab B prices card 1 again (a new key replaces the card's key) and runs it.
    const again = await estimateRoute.POST(post("/api/generate/estimate", { ...set[0]!.req, replaces: set[0]!.key }));
    const k1 = ((await again.json()) as { estimate: GenEstimate }).estimate;
    expect(k1.approvalKey).not.toBe(set[0]!.key);
    const theirs = await jobOf(await generate.POST(post("/api/generate", runBody(set[0]!.req, k1))));
    const before = { spent: spent(), jobs: jobCount() };
    const net = bridge();
    const end = await runAll("turn-r9", set, OPTS);
    await settleJobs();
    expect(net.accepted().map((c) => c.key).sort()).toEqual(set.slice(1).map((c) => c.key).sort());
    expect(net.starts().some((c) => c.key === set[0]!.key)).toBe(false);
    expect(startedJob(set[0]!.key)?.id).toBe(theirs.id);
    expect(end.phase === "done" && end.summary).not.toMatch(/made/);
    await vi.waitFor(() => expect(runAllState("turn-r9")).toEqual({ phase: "done", summary: "8 placed" }));
    expect(startedJob(set[0]!.key)).toMatchObject({ id: theirs.id, status: "success" });
    expect(jobCount()).toBe(before.jobs + 7);
    expect(spent()).toBe(before.spent + set.slice(1).reduce((n, c) => n + c.estimate.credits, 0));
  });

  it("R10 (fix batch 1, WARN 4): four foreign jobs hold every slot: the run waits (Stop offered), Stop ends the retries, nothing starts", async () => {
    const shots = await board("ra-r10");
    const set = await cards("ra-r10", shots);
    // Four slow jobs started elsewhere hold the server's four slots.
    process.env.STASH_MOCK_GEN_DELAY_MS = "600";
    for (const c of set.slice(4)) expect((await generate.POST(post("/api/generate", runBody(c.req, c.estimate)))).status).toBe(202);
    const before = { spent: spent(), jobs: jobCount() };
    const net = bridge();
    const run = runAll("turn-r10", set.slice(0, 4), OPTS);
    await vi.waitFor(() => expect(net.starts().length).toBeGreaterThanOrEqual(8), { timeout: 1000, interval: 5 });
    expect(runAllState("turn-r10")).toEqual({ phase: "running", total: 4, waiting: 4, stopping: false });
    stopRunAll("turn-r10");
    expect(await run).toEqual({ phase: "done", summary: "4 not started" });
    const posted = net.starts().length;
    await new Promise((r) => setTimeout(r, 150));
    expect(net.starts().length).toBe(posted);
    expect(jobCount()).toBe(before.jobs);
    expect(spent()).toBe(before.spent);
  });

  it("R11 (fix batch 1, WARN 5): the options read lists the open frame jobs of one canvas only, and the key and cap reads are never cached", async () => {
    const shots = await board("ra-r11");
    const set = await cards("ra-r11", shots.slice(0, 1));
    const other = await cards("ra-r11b", (await board("ra-r11b")).slice(0, 1));
    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const mine = await jobOf(await generate.POST(post("/api/generate", runBody(set[0]!.req, set[0]!.estimate))));
    await generate.POST(post("/api/generate", runBody(other[0]!.req, other[0]!.estimate)));
    const loose: GenEstimateRequest = { mode: "generate", prompt: "a loose picture on the canvas", sources: [], canvas: { canvasId: "ra-r11" } };
    const looseEst = ((await (await estimateRoute.POST(post("/api/generate/estimate", loose))).json()) as { estimate: GenEstimate }).estimate;
    expect((await generate.POST(post("/api/generate", runBody(loose, looseEst)))).status).toBe(202);
    const read = async (q: string) => ((await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options${q}`))).json()) as { open?: GenJob[] }).open;
    expect((await read("?canvas=ra-r11"))?.map((j) => j.id)).toEqual([mine.id]);
    expect(await read("?canvas=nowhere")).toEqual([]);
    expect((await optionsRoute.GET(new Request(`${BASE}/api/generate/options?canvas=${"x".repeat(101)}`))).status).toBe(400);
    await settleJobs();
    expect(await read("?canvas=ra-r11")).toEqual([]);
    // The reads Run all makes before it spends: key status and the cap, both past any cache.
    process.env.STASH_MOCK_GEN_DELAY_MS = "60";
    const net = bridge();
    const two = await cards("ra-r11", shots.slice(1, 3));
    await runAll("turn-r11", two, OPTS);
    await settleJobs();
    const reads = net.calls.filter((c) => c.method === "GET" && (c.path === "/api/generate/options" || two.some((t) => c.path === keyPath(t.key))));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(reads.every((c) => c.cache === "no-store")).toBe(true);
  });
});
