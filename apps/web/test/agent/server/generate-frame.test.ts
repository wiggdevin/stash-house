// @vitest-environment node
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GenJobResponseSchema, type ChatEvent, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("genframe");
const { buildUserItem, getStore } = await import("@stash/data");
const { addText, createFrame, frameChildren, getFrame, joinMake, listItemNodes, LOCAL, placeItem, remove, setAnim, setFrameMake, setLocked, setShotStill, setTiming } = await import("@stash/doc");
const { TOOL_HANDLERS } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { runBody } = await import("@/agent-ui/run-body");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");

let sync: Awaited<ReturnType<typeof startTestSync>>;
beforeAll(async () => { sync = await startTestSync({ dbPath: join(dir, "canvas.db") }); fixtureScope(); process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`; });
beforeEach(async () => { await settleJobs(); process.env.STASH_GEN_DAILY_CAP = "50"; delete process.env.STASH_MOCK_GEN_FAIL; delete process.env.STASH_MOCK_GEN_DELAY_MS; });
afterAll(async () => { await settleJobs(); await sync.stop(); rmSync(dir, { recursive: true, force: true }); });

const SB = "m_" + "1".repeat(32), SITE = "m_" + "2".repeat(32), BOOK_KEY = Symbol.for("stash.gen-approvals");
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const countOf = (table: string) => (getStore(fixtureScope()).prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = :workspace`).get() as { n: number }).n;
const jobCount = () => countOf("generation_jobs"), itemCount = () => countOf("items");
const onDoc = <T>(canvasId: string, fn: (doc: Y.Doc) => T) => withFixtureDoc(sync.hocuspocus, canvasId, fn);
const OldCanvasTarget = z.strictObject({ canvasId: z.string(), x: z.number().optional(), y: z.number().optional() });
type CardEvent = Extract<ChatEvent, { type: "estimate" }> & { frameRequest?: GenEstimateRequest };

async function seed(canvasId: string) {
  const looseItem = buildUserItem({ kind: "link", title: "Loose", payload: { url: "https://example.test/loose" } });
  getStore(fixtureScope()).putItem(looseItem);
  return onDoc(canvasId, (doc) => {
    const shots = [0, 1].map((i) => { const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, LOCAL); if (i === 0) setFrameMake(doc, id, SB, LOCAL); else joinMake(doc, id, SB, i, LOCAL); return id; });
    const plain = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 3000, width: 1080, height: 1350, name: "Plain" }, LOCAL);
    const twin = createFrame(doc, { makeType: "ad", presetId: "custom", x: 1500, y: 3000, width: 1080, height: 1350, name: "Plain 2" }, LOCAL);
    const site = createFrame(doc, { makeType: "site", presetId: "custom", x: 4000, y: 3000, width: 1440, height: 900, name: "Site" }, LOCAL); setFrameMake(doc, site, SITE, LOCAL);
    const view = createFrame(doc, { makeType: "site", presetId: "custom", x: 6000, y: 3000, width: 1440, height: 900, name: "About" }, LOCAL);
    const m = doc.getMap("artboards").get(view) as Y.Map<unknown>;
    doc.transact(() => { m.set("makeId", SITE); m.set("sitePage", "about"); }, LOCAL);
    const loose = placeItem(doc, { itemId: looseItem.id, itemKind: "link", name: "Loose", x: -3000, y: 0, width: 400, height: 300 }, LOCAL);
    return { shots, plain, twin, site, view, loose };
  });
}

function liveRun(canvasId: string, selectedNodeIds: readonly string[] = []) {
  const runId = `r_${createHash("md5").update(canvasId).digest("hex")}`, events: ChatEvent[] = [];
  agentGlobals().runs.set(runId, { runId, scope: `canvas:${canvasId}`, agentName: "chat", conversationId: "c1", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 5, generations: 0, sourceItemIds: new Set(), selectedNodeIds, push: (e: ChatEvent) => events.push(e) } as never);
  return { runId, events };
}
async function toolEstimate(canvasId: string, context: Record<string, unknown>, input: Record<string, unknown>, opts: { runId?: string; noCanvas?: boolean } = {}) {
  const canvas = opts.noCanvas ? undefined : new Y.Doc();
  if (canvas) Y.applyUpdate(canvas, await onDoc(canvasId, (d) => Y.encodeStateAsUpdate(d)));
  const config = readConfig({ STASH_API: `${BASE}/api`, STASH_SYNC: "ws://127.0.0.1:9", STASH_AGENT_NAME: "chat", STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", ...context }), STASH_AGENT_RUN: "r1" });
  const posted: GenEstimateRequest[] = [];
  const api = async (path: string, init?: RequestInit) => {
    if (path !== "/generate/estimate") return Response.json({ error: "not in test" }, { status: 404 });
    posted.push(JSON.parse(String(init?.body)));
    const headers = new Headers(init?.headers); if (opts.runId) headers.set("x-stash-agent-run", opts.runId);
    return estimateRoute.POST(new Request(`${BASE}/api${path}`, { ...init, headers }));
  };
  const text = (await TOOL_HANDLERS.estimate_generation({ config, api, canvas, budget: { generations: 0, removals: 0 } } as never, { mode: "generate", prompt: "a wide desert road at dawn", ...input } as never)) as string;
  const out = JSON.parse(text.slice(text.indexOf("\n") + 1)) as { estimate: GenEstimate } & Record<string, unknown>;
  return { out, estimate: out.estimate, request: posted.at(-1)! };
}
async function cardEstimate(canvasId: string, context: { selectedNodeIds?: string[] } & Record<string, unknown>, input: Record<string, unknown>) {
  const live = liveRun(canvasId, context.selectedNodeIds ?? []), { estimate } = await toolEstimate(canvasId, context, input, { runId: live.runId });
  const card = live.events.find((e): e is CardEvent => e.type === "estimate")!;
  expect(card.estimate.approvalKey).toBe(estimate.approvalKey);
  return { estimate, card, stored: card.request, request: (card.frameRequest ?? card.request)! };
}

const run = async (body: unknown) => { const res = await generate.POST(post("/api/generate", body)); return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string } }; };
const getJob = async (id: string) => GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;
const frameSnap = (canvasId: string, frameId: string) => onDoc(canvasId, (doc) => JSON.stringify([getFrame(doc, frameId), frameChildren(doc, frameId)]));
const quoteOf = (key: string) => (globalThis as Record<symbol, { approvals: Map<string, Record<string, unknown>> }>)[BOOK_KEY]!.approvals.get(key);
const routeEstimate = async (body: Record<string, unknown>, runId?: string) => {
  const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a wide desert road at dawn", ...body }, runId ? { "x-stash-agent-run": runId } : {}));
  return { status: res.status, body: (await res.json()) as { estimate?: GenEstimate; error?: string; code?: string } };
};
const keyStatus = async (key: string) => { const res = await jobRoute.GET(new Request(`${BASE}/api/generate/${key}`), { params: Promise.resolve({ jobId: key }) }); return { status: res.status, body: (await res.json()) as { key?: { status: string; job?: GenJob } } }; };

describe("W1-B1 frame generation", () => {
  it.each(["motion", "ad"] as const)("lands a mock image centred on top of a bound %s frame", async (makeType) => {
    const cid = "gf-bound-" + makeType;
    const { frameId, original } = await onDoc(cid, (doc) => {
      const frameId = createFrame(doc, { makeType, x: 420, y: -90, width: 800, height: 520 }, LOCAL);
      setFrameMake(doc, frameId, "m_" + "3".repeat(32), LOCAL);
      const id = addText(doc, { frameId, text: "Headline", width: 300, height: 60 }, LOCAL);
      if (makeType === "motion") { setTiming(doc, frameId, { durationS: 10 }, LOCAL); setAnim(doc, id, [{ prop: "opacity", t: 0, dur: 2, from: 0, to: 1, ease: "linear" }], LOCAL); }
      return { frameId, original: frameChildren(doc, frameId) };
    });
    const { request, estimate } = await cardEstimate(cid, { selectedNodeIds: [frameId] }, { frameId });
    expect(estimate).toMatchObject({ model: "mock-image-1", frame: { id: frameId, crop: false } });
    const started = await run(runBody(request, estimate)); expect(started.status).toBe(202); await settleJobs();
    const done = await getJob(started.body.job!.id);
    expect(done).toMatchObject({ status: "success", frameId, landing: { placed: true } });
    await onDoc(cid, (doc) => {
      const layers = frameChildren(doc, frameId);
      expect(layers.slice(0, -1)).toEqual(original);
      expect(layers.at(-1)).toMatchObject({ type: "layer", mediaKind: "image", itemId: done.itemId, fit: "contain", left: 420, top: -90, width: 800, height: 520 });
      expect(layers.at(-1)?.anim).toBeUndefined();
      if (makeType === "motion") expect(getFrame(doc, frameId)?.durationS).toBe(10);
    });
  });

  it("B1/B6/B8: lands 16:9 layer in shot with full provenance and lands frameless beside selection", async () => {
    const { shots, loose } = await seed("gf-b1");
    const { out, request: posted } = await toolEstimate("gf-b1", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    expect(out).not.toHaveProperty("generationsLeft"); expect(posted.canvas).toEqual({ canvasId: "gf-b1", frameId: shots[0] });
    const { estimate, card, stored, request } = await cardEstimate("gf-b1", { selectedNodeIds: [shots[0]!] }, { frameId: shots[0] });
    expect(stored).toBeUndefined();
    expect(card.frameRequest).toMatchObject({ mode: "generate", prompt: "a wide desert road at dawn", canvas: { canvasId: "gf-b1", frameId: shots[0] } });
    expect(estimate).toMatchObject({ model: "mock-image-1", resolution: "2k", aspect: "16:9", width: 2048, height: 1152, frame: { id: shots[0], name: "Shot 1", width: 1920, height: 1080, crop: false, smaller: false } });
    const started = await run(runBody(request, estimate));
    expect([started.status, started.body.job!.nodeId]).toEqual([202, null]); await settleJobs();
    const job = started.body.job!, row = agentStore(fixtureScope()).getJob(job.id)!, item = getStore(fixtureScope()).getItem(job.itemId)!;
    expect(await getJob(job.id)).toMatchObject({ status: "success", frameId: shots[0], aspect: "16:9", landing: { placed: true, reason: null } });
    expect(row).toMatchObject({ prompt: "a wide desert road at dawn", model: "mock-image-1", resolution: "2k", aspect: "16:9", sources: [], canvasId: "gf-b1", frameId: shots[0], width: 2048, height: 1152, credits: estimate.credits, approvedCredits: estimate.credits, chargedCredits: estimate.credits, approvalKey: estimate.approvalKey });
    if (item.kind !== "image") throw new Error("not an image");
    expect(item.payload.width).toBeGreaterThanOrEqual(1920); expect(item.payload.height).toBeGreaterThanOrEqual(1080);
    expect(item.provenance.generation).toMatchObject({ jobId: row.id, prompt: "a wide desert road at dawn", model: "mock-image-1", resolution: "2k", aspect: "16:9", sourceItemIds: [], canvasId: "gf-b1", frameId: shots[0], quotedCredits: estimate.credits, chargedCredits: estimate.credits });
    const { kids, roots } = await onDoc("gf-b1", (doc) => ({ kids: frameChildren(doc, shots[0]!), roots: listItemNodes(doc).filter((n) => n.itemId === job.itemId) }));
    expect([kids[0], roots]).toEqual([expect.objectContaining({ type: "layer", itemId: job.itemId, name: "sb.still", width: 1920, height: 1080, fit: "cover" }), []]);

    const b6 = await cardEstimate("gf-b1", { selectedNodeIds: [loose] }, {});
    expect([b6.request.canvas?.frameId, OldCanvasTarget.safeParse(b6.stored!.canvas).success]).toEqual([undefined, true]);
    const b6Job = (await run(runBody(b6.request, b6.estimate))).body.job!; await settleJobs();
    const b6Item = getStore(fixtureScope()).getItem(b6Job.itemId)!;
    if (b6Item.kind !== "image") throw new Error("not an image");
    const { node, sel } = await onDoc("gf-b1", (doc) => ({ node: listItemNodes(doc).find((n) => n.itemId === b6Job.itemId)!, sel: listItemNodes(doc).find((n) => n.id === loose)! }));
    expect(node.width / node.height).toBeCloseTo((b6Item.payload.width ?? 0) / (b6Item.payload.height ?? 1), 2);
    expect([node.width, node.height]).not.toEqual([512, 512]);
    expect(Math.abs(node.top - sel.top)).toBeLessThan(sel.height);
    const gap = node.left - node.width / 2 - (sel.left + sel.width / 2);
    expect(gap).toBeGreaterThanOrEqual(0); expect(gap).toBeLessThan(node.width);
  });

  it("B2/B3/B4: deduplicates concurrent/post-restart approvals, leaves failed/deleted/locked frames intact", async () => {
    const { shots } = await seed("gf-b2");
    process.env.STASH_MOCK_GEN_DELAY_MS = "300";
    const { estimate, request } = await toolEstimate("gf-b2", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    const body = runBody(request, estimate), before = { spent: spent(), jobs: jobCount() };
    const [a, b] = await Promise.all([run(body), run(body)]);
    expect([a.status, b.status, b.body.job!.id, (await run(body)).body.job!.id]).toEqual([202, 202, a.body.job!.id, a.body.job!.id]);
    await settleJobs();
    expect((await run(body)).body.job!.id).toBe(a.body.job!.id);
    (globalThis as Record<symbol, { approvals: Map<string, unknown> }>)[BOOK_KEY]!.approvals.clear();
    expect([(await run(body)).body.job!.id, jobCount(), spent()]).toEqual([a.body.job!.id, before.jobs + 1, before.spent + estimate.credits]);

    delete process.env.STASH_MOCK_GEN_DELAY_MS; process.env.STASH_MOCK_GEN_FAIL = "provider_error";
    const fEst = await toolEstimate("gf-b2", { selectedNodeIds: [shots[1]] }, { frameId: shots[1] }), at = await frameSnap("gf-b2", shots[1]!), b3 = { spent: spent(), items: itemCount() };
    const fRun = await run(runBody(fEst.request, fEst.estimate)); await settleJobs();
    expect(await getJob(fRun.body.job!.id)).toMatchObject({ status: "failure", errorCode: "provider_error", landing: { placed: false, reason: expect.stringMatching(/frame was left as it was/) } });
    expect([await frameSnap("gf-b2", shots[1]!), itemCount(), spent()]).toEqual([at, b3.items, b3.spent]);
    delete process.env.STASH_MOCK_GEN_FAIL;

    const s4 = await seed("gf-b4"); process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const e1 = await toolEstimate("gf-b4", { selectedNodeIds: s4.shots }, { frameId: s4.shots[0] }), e2 = await toolEstimate("gf-b4", { selectedNodeIds: s4.shots }, { frameId: s4.shots[1] });
    const j1 = (await run(runBody(e1.request, e1.estimate))).body.job!, j2 = (await run(runBody(e2.request, e2.estimate))).body.job!;
    await onDoc("gf-b4", (doc) => { remove(doc, [s4.shots[0]!], LOCAL); setLocked(doc, [s4.shots[1]!], true, LOCAL); });
    await settleJobs();
    for (const [job, why] of [[j1, /not on this canvas/], [j2, /locked/]] as const) {
      expect(await getJob(job.id)).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(why) } });
      expect(getStore(fixtureScope()).getItem(job.itemId)).toBeTruthy();
    }
    expect(await onDoc("gf-b4", (doc) => ({ gone: getFrame(doc, s4.shots[0]!), kids: frameChildren(doc, s4.shots[1]!) }))).toEqual({ gone: null, kids: [] });
  });

  it("B5 & sync-outage: refuses site/unselected/no-canvas/busy-slot/tampered/resized/rebound frames and unreachable sync", { timeout: 40_000 }, async () => {
    const { shots, plain, twin, site, view } = await seed("gf-b5"), b0 = { spent: spent(), jobs: jobCount() };
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [view] }, { frameId: view })).rejects.toThrow(/page view of a site.*site tools/);
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [site] }, { frameId: site })).rejects.toThrow(/site frame.*site tools/);
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "x", canvas: { canvasId: "gf-b5", frameId: view } }))).status).toBe(422);
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [] }, { frameId: shots[0] })).rejects.toThrow(/select/i);
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [shots[1]] }, { frameId: shots[0] })).rejects.toThrow(/select/i);
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] }, { noCanvas: true })).rejects.toThrow(/canvas conversation/);

    const e0 = await toolEstimate("gf-b5", { selectedNodeIds: shots }, { frameId: shots[0] }), body = runBody(e0.request, e0.estimate)!, p = await toolEstimate("gf-b5", { selectedNodeIds: [plain, twin] }, { frameId: plain });
    for (const bad of [{ ...body, canvas: { canvasId: "gf-b5" } }, { ...body, canvas: { canvasId: "gf-b5", frameId: shots[1] } }, { ...body, approved: { ...body.approved, key: undefined } }, { ...runBody(p.request, p.estimate)!, canvas: { canvasId: "gf-b5", frameId: twin } }])
      expect(await run(bad)).toMatchObject({ status: 409, body: { code: "estimate_changed" } });
    expect([spent(), jobCount()]).toEqual([b0.spent, b0.jobs]);

    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const o1 = await toolEstimate("gf-b5", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] }), o2 = await toolEstimate("gf-b5", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    expect([(await run(runBody(o1.request, o1.estimate))).status, (await run(runBody(o2.request, o2.estimate))).status]).toEqual([202, 409]);
    await expect(toolEstimate("gf-b5", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] })).rejects.toThrow(/already being made/);
    await settleJobs(); delete process.env.STASH_MOCK_GEN_DELAY_MS;

    const r1 = await toolEstimate("gf-b5", { selectedNodeIds: shots }, { frameId: shots[0] }), r2 = await toolEstimate("gf-b5", { selectedNodeIds: shots }, { frameId: shots[1] });
    await onDoc("gf-b5", (doc) => { doc.transact(() => (doc.getMap("artboards").get(shots[0]!) as Y.Map<unknown>).set("width", 1000), LOCAL); doc.transact(() => (doc.getMap("artboards").get(shots[1]!) as Y.Map<unknown>).set("makeId", "m_" + "3".repeat(32)), LOCAL); });
    for (const e of [r1, r2]) expect(await run(runBody(e.request, e.estimate))).toMatchObject({ status: 409, body: { code: "estimate_changed" } });

    const sSync = await seed("gf-sync"), live = process.env.STASH_SYNC_URL;
    try { process.env.STASH_SYNC_URL = "ws://127.0.0.1:9"; expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "x", canvas: { canvasId: "gf-sync", frameId: sSync.shots[0] } }))).status).toBe(503); } finally { process.env.STASH_SYNC_URL = live; }
    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const es = await toolEstimate("gf-sync", { selectedNodeIds: [sSync.shots[0]] }, { frameId: sSync.shots[0] }), js = (await run(runBody(es.request, es.estimate))).body.job!;
    process.env.STASH_SYNC_URL = "ws://127.0.0.1:9";
    try { await settleJobs(); } finally { process.env.STASH_SYNC_URL = live; }
    expect(await getJob(js.id)).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(/not reachable/) } });
  });

  it("fix batch 1: quote pinning, route authority, slot swap, re-price chains, resize, and real size/charge", async () => {
    const { shots, plain, twin } = await seed("gf-fb"), target = (frameId: string) => ({ canvas: { canvasId: "gf-fb", frameId } });
    const one = await toolEstimate("gf-fb", { selectedNodeIds: shots }, { frameId: shots[0] }), big = await toolEstimate("gf-fb", { selectedNodeIds: shots }, { frameId: shots[1], resolution: "4k" }), body = runBody(one.request, one.estimate)!;
    for (const bad of [{ ...body, resolution: "4k", maxCredits: big.estimate.credits, approved: { ...body.approved, resolution: "4k", credits: big.estimate.credits } }, { ...body, maxCredits: body.maxCredits + 3 }, { ...body, prompt: "a different picture" }])
      expect(await run(bad)).toMatchObject({ status: 409, body: { code: "estimate_changed" } });
    expect((await run(body)).status).toBe(202); await settleJobs();

    for (const runId of [liveRun("gf-fb", []).runId, liveRun("gf-fb", [shots[1]!]).runId, liveRun("gf-fb-other", [shots[0]!]).runId, `r_${"0".repeat(32)}`]) expect((await routeEstimate(target(shots[0]!), runId)).status).toBe(403);
    const own = await onDoc("gf-fb", (doc) => createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 6000, width: 1080, height: 1350, name: "Agent frame" }, "agent:chat"));
    const sel = await routeEstimate(target(shots[0]!), liveRun("gf-fb", [shots[0]!]).runId), owner = await routeEstimate(target(shots[0]!));
    expect([sel.status, quoteOf(sel.body.estimate!.approvalKey!)?.authority, (await routeEstimate(target(own), liveRun("gf-fb", []).runId)).status, quoteOf(owner.body.estimate!.approvalKey!)?.authority]).toEqual([200, "run", 200, "owner"]);

    const b = await toolEstimate("gf-fb", { selectedNodeIds: [plain] }, { frameId: plain, prompt: "image b" }), jobB = (await run(runBody(b.request, b.estimate))).body.job!; await settleJobs();
    const itemB = getStore(fixtureScope()).getItem(jobB.itemId)!;
    process.env.STASH_MOCK_GEN_DELAY_MS = "500";
    const c = await toolEstimate("gf-fb", { selectedNodeIds: shots }, { frameId: shots[0], prompt: "image c" }), jobC = (await run(runBody(c.request, c.estimate))).body.job!;
    expect((await onDoc("gf-fb", (doc) => setShotStill(doc, SB, shots[0]!, itemB as never, null, LOCAL))).ok).toBe(true);
    await settleJobs();
    expect(await getJob(jobC.id)).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(/^made, not placed: .*changed after the approval/) } });
    expect(await onDoc("gf-fb", (doc) => frameChildren(doc, shots[0]!).map((n) => (n as { itemId?: string }).itemId))).toEqual([itemB.id]);
    delete process.env.STASH_MOCK_GEN_DELAY_MS;

    const k0 = (await routeEstimate(target(plain))).body.estimate!, k1 = (await routeEstimate({ ...target(plain), replaces: k0.approvalKey })).body.estimate!;
    const mkB = (e: GenEstimate) => runBody({ mode: "generate", prompt: "a wide desert road at dawn", sources: [], ...target(plain) }, e);
    expect([(await routeEstimate({ ...target(plain), replaces: k0.approvalKey })).status, (await keyStatus(k0.approvalKey!)).body.key, (await keyStatus(k1.approvalKey!)).body.key, (await keyStatus(`a_${"e".repeat(32)}`)).body.key, (await run(mkB(k0))).status]).toEqual([409, { status: "replaced" }, { status: "unused" }, { status: "unknown" }, 409]);
    const jK1 = (await run(mkB(k1))).body.job!; await settleJobs();
    expect([(await keyStatus(k0.approvalKey!)).body.key, (await routeEstimate({ ...target(plain), replaces: k1.approvalKey })).status]).toEqual([expect.objectContaining({ status: "job", job: expect.objectContaining({ id: jK1.id }) }), 409]);
    delete (globalThis as Record<symbol, unknown>)[BOOK_KEY];
    expect([(await keyStatus(k1.approvalKey!)).body.key, (await keyStatus(k0.approvalKey!)).body.key, (await run(mkB(k0))).status, (await routeEstimate({ ...target(plain), replaces: k0.approvalKey })).status]).toEqual([expect.objectContaining({ status: "job", job: expect.objectContaining({ id: jK1.id }) }), expect.objectContaining({ status: "job", job: expect.objectContaining({ id: jK1.id }) }), 409, 409]);

    const small = await toolEstimate("gf-fb", { selectedNodeIds: [plain] }, { frameId: plain }), named = await toolEstimate("gf-fb", { selectedNodeIds: [plain] }, { frameId: plain, resolution: small.estimate.resolution });
    await onDoc("gf-fb", (doc) => doc.transact(() => { const m = doc.getMap("artboards").get(plain) as Y.Map<unknown>; m.set("width", 3000); m.set("height", 3750); }, LOCAL));
    const reprice = (e: typeof small) => routeEstimate({ ...target(plain), model: e.estimate.model, resolution: e.estimate.resolution, replaces: e.estimate.approvalKey });
    expect((await reprice(small)).body.estimate!.resolution).not.toBe(small.estimate.resolution);
    expect((await reprice(named)).body.estimate!.resolution).toBe(small.estimate.resolution);

    const sources = [{ itemId: jobB.itemId, part: "cover" }], real = mockProvider.follow;
    const spy = vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => ({ ...(await real(id, input)), bytes: solidPng(800, 1000, [9, 9, 9]), width: 800, height: 1000, credits: 7 }));
    try {
      const remix = { mode: "remix" as const, prompt: "remix it", sources, ...target(twin) }, e = await routeEstimate(remix), jR = (await run(runBody(remix, e.body.estimate!))).body.job!;
      await settleJobs();
      const row = agentStore(fixtureScope()).getJob(jR.id)!;
      expect(row).toMatchObject({ credits: e.body.estimate!.credits, chargedCredits: 7, resultWidth: 800, resultHeight: 1000, sizeNote: `asked ${row.width} × ${row.height} px, received 800 × 1000 px` });
      expect(getStore(fixtureScope()).getItem(row.itemId)!.provenance.generation).toMatchObject({ sourceItemIds: [jobB.itemId], sources, quotedCredits: e.body.estimate!.credits, chargedCredits: 7 });
    } finally { spy.mockRestore(); }
  });
});
