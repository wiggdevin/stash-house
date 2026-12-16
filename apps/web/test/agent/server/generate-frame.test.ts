import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * W1-B1, one picture lands in its frame. Tool level, mock provider, no chat model: the estimate_generation handler of
 * the stash MCP server runs against the real routes (in process) and a real sync server; the approval is the card's
 * POST /api/generate body (runBody). Checks B1-B6 and B8 of the brief.
 */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GenJobResponseSchema, type ChatEvent, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("genframe");
const { buildUserItem, getStore } = await import("@stash/data");
const { addText, setAnim, setTiming, createFrame, frameChildren, getFrame, joinMake, listItemNodes, LOCAL, remove, setFrameMake, setLocked, setShotStill, placeItem } = await import("@stash/doc");
const { TOOL_HANDLERS } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { settleJobs, agentStore, agentGlobals } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { runBody } = await import("@/agent-ui/run-body");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");

let sync: Awaited<ReturnType<typeof startTestSync>>;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  fixtureScope();
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
}, 35000);

beforeEach(async () => {
  await settleJobs();
  process.env.STASH_GEN_DAILY_CAP = "50";
  delete process.env.STASH_MOCK_GEN_FAIL;
  delete process.env.STASH_MOCK_GEN_DELAY_MS;
});

afterAll(async () => {
  await settleJobs();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

const SB = "m_" + "1".repeat(32);
const SITE = "m_" + "2".repeat(32);
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const jobCount = () => (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM generation_jobs WHERE workspace_id = :workspace").get() as { n: number }).n;
const itemCount = () => (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM items WHERE workspace_id = :workspace").get() as { n: number }).n;
const onDoc = <T>(canvasId: string, fn: (doc: Y.Doc) => T) => withFixtureDoc(sync.hocuspocus, canvasId, fn);

/** A two-shot storyboard (1920 x 1080), two plain frames of one size, a built site frame, a page view of it and a loose item node. */
async function seed(canvasId: string) {
  const looseItem = buildUserItem({ kind: "link", title: "Loose", payload: { url: "https://example.test/loose" } });
  getStore(fixtureScope()).putItem(looseItem);
  return onDoc(canvasId, (doc) => {
    const shots = [0, 1].map((i) => {
      const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, LOCAL);
      if (i === 0) setFrameMake(doc, id, SB, LOCAL);
      else joinMake(doc, id, SB, i, LOCAL);
      return id;
    });
    const plain = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 3000, width: 1080, height: 1350, name: "Plain" }, LOCAL);
    // Its twin: same kind, size and state, so only the approval's own target tells them apart.
    const twin = createFrame(doc, { makeType: "ad", presetId: "custom", x: 1500, y: 3000, width: 1080, height: 1350, name: "Plain 2" }, LOCAL);
    const site = createFrame(doc, { makeType: "site", presetId: "custom", x: 4000, y: 3000, width: 1440, height: 900, name: "Site" }, LOCAL);
    setFrameMake(doc, site, SITE, LOCAL);
    const view = createFrame(doc, { makeType: "site", presetId: "custom", x: 6000, y: 3000, width: 1440, height: 900, name: "About" }, LOCAL);
    const m = doc.getMap("artboards").get(view) as Y.Map<unknown>;
    doc.transact(() => {
      m.set("makeId", SITE);
      m.set("sitePage", "about");
    }, LOCAL);
    const loose = placeItem(doc, { itemId: looseItem.id, itemKind: "link", name: "Loose", x: -3000, y: 0, width: 400, height: 300 }, LOCAL);
    return { shots, plain, twin, site, view, loose };
  });
}

/** A live chat run on the canvas (what the runner registers): its estimate events are the cards the chat stores. */
function liveRun(canvasId: string, selectedNodeIds: readonly string[] = []) {
  const runId = `r_${createHash("md5").update(canvasId).digest("hex")}`;
  const events: ChatEvent[] = [];
  agentGlobals().runs.set(runId, { runId, scope: `canvas:${canvasId}`, agentName: "chat", conversationId: "c1", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 5, generations: 0, sourceItemIds: new Set(), selectedNodeIds, push: (e: ChatEvent) => events.push(e) } as never);
  return { runId, events };
}

/**
 * The canvas target of a stored estimate card as the release before W1-B1 (967c12ea) reads it: a strict object of
 * canvasId, x and y. A stored chat event that fails this breaks the conversation on a rollback.
 */
const OldCanvasTarget = z.strictObject({ canvasId: z.string(), x: z.number().optional(), y: z.number().optional() });

/** The stash MCP tool context with `api` bridged to the route handlers in process and the canvas as it is now. */
async function toolCtx(canvasId: string, context: Record<string, unknown>, opts: { runId?: string; noCanvas?: boolean } = {}) {
  const update = await onDoc(canvasId, (d) => Y.encodeStateAsUpdate(d));
  const canvas = opts.noCanvas ? undefined : new Y.Doc();
  if (canvas) Y.applyUpdate(canvas, update);
  const config = readConfig({
    STASH_API: "http://127.0.0.1:5351/api",
    STASH_SYNC: "ws://127.0.0.1:9",
    STASH_AGENT_NAME: "chat",
    STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId }),
    STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", ...context }),
    STASH_AGENT_RUN: "r1",
  });
  const posted: GenEstimateRequest[] = [];
  const api = async (path: string, init?: RequestInit) => {
    if (path === "/generate/estimate") {
      posted.push(JSON.parse(String(init?.body)));
      const headers = new Headers(init?.headers);
      if (opts.runId) headers.set("x-stash-agent-run", opts.runId);
      return estimateRoute.POST(new Request(`${BASE}/api${path}`, { ...init, headers }));
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  };
  return { ctx: { config, api, canvas, budget: { generations: 0, removals: 0 } }, posted };
}

/** estimate_generation through the tool: the estimate it got and the request it priced (the card runs exactly that). */
async function toolEstimate(canvasId: string, context: Record<string, unknown>, input: Record<string, unknown>, opts: { runId?: string; noCanvas?: boolean } = {}) {
  const { ctx, posted } = await toolCtx(canvasId, context, opts);
  const text = (await TOOL_HANDLERS.estimate_generation(ctx as never, { mode: "generate", prompt: "a wide desert road at dawn", ...input } as never)) as string;
  const out = JSON.parse(text.slice(text.indexOf("\n") + 1)) as { estimate: GenEstimate } & Record<string, unknown>;
  return { out, estimate: out.estimate, request: posted.at(-1)! };
}

type CardEvent = Extract<ChatEvent, { type: "estimate" }> & { frameRequest?: GenEstimateRequest };

/** estimate_generation in a live chat run, and the request the stored card runs (frameRequest, else request, as ChatPanel does). */
async function cardEstimate(canvasId: string, context: { selectedNodeIds?: string[] } & Record<string, unknown>, input: Record<string, unknown>) {
  const live = liveRun(canvasId, context.selectedNodeIds ?? []);
  const { estimate } = await toolEstimate(canvasId, context, input, { runId: live.runId });
  const card = live.events.find((e): e is CardEvent => e.type === "estimate")!;
  expect(card.estimate.approvalKey).toBe(estimate.approvalKey);
  return { estimate, card, stored: card.request, request: (card.frameRequest ?? card.request)! };
}

const run = async (body: unknown) => {
  const res = await generate.POST(post("/api/generate", body));
  return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string } };
};
const getJob = async (id: string) => GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;
const frameSnapshot = (canvasId: string, frameId: string) => onDoc(canvasId, (doc) => JSON.stringify([getFrame(doc, frameId), frameChildren(doc, frameId)]));

describe("W1-B1 a generation that names a frame", () => {
  it.each(["motion", "ad"] as const)("lands a mock image centred on top of a bound %s frame", async (makeType) => {
    const canvasId = "gf-bound-" + makeType;
    const { frameId, original } = await onDoc(canvasId, (doc) => {
      const frameId = createFrame(doc, { makeType, x: 420, y: -90, width: 800, height: 520 }, LOCAL);
      setFrameMake(doc, frameId, "m_" + "3".repeat(32), LOCAL);
      const id = addText(doc, { frameId, text: "Headline", width: 300, height: 60 }, LOCAL);
      if (makeType === "motion") {
        setTiming(doc, frameId, { durationS: 10 }, LOCAL);
        setAnim(doc, id, [{ prop: "opacity", t: 0, dur: 2, from: 0, to: 1, ease: "linear" }], LOCAL);
      }
      return { frameId, original: frameChildren(doc, frameId) };
    });
    const { request, estimate } = await cardEstimate(canvasId, { selectedNodeIds: [frameId] }, { frameId });
    expect(estimate.model).toBe("mock-image-1");
    // The picture is contained whole in a bound frame, so the card must not say "cropped" (800 x 520 is no offered aspect).
    expect(estimate.frame).toMatchObject({ id: frameId, crop: false });
    const started = await run(runBody(request, estimate));
    expect(started.status).toBe(202);
    await settleJobs();
    const done = await getJob(started.body.job!.id);
    expect(done).toMatchObject({ status: "success", frameId, landing: { placed: true } });
    await onDoc(canvasId, (doc) => {
      const layers = frameChildren(doc, frameId);
      expect(layers.slice(0, -1)).toEqual(original);
      expect(layers.at(-1)).toMatchObject({
        type: "layer", mediaKind: "image", itemId: done.itemId, fit: "contain", left: 420, top: -90, width: 800, height: 520,
      });
      expect(layers.at(-1)?.anim).toBeUndefined();
      if (makeType === "motion") expect(getFrame(doc, frameId)?.durationS).toBe(10);
    });
  });

  it("B1: one estimate with a frameId on a 1920 x 1080 shot and one approval land a 16:9 layer in the shot, at least its size, nothing at the root", async () => {
    const { shots } = await seed("gf-b1");
    const { out, request: posted } = await toolEstimate("gf-b1", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    expect(out).not.toHaveProperty("generationsLeft");
    expect(posted.canvas).toEqual({ canvasId: "gf-b1", frameId: shots[0] });
    // The frame card keeps no legacy runnable request (B-06); its full request is in frameRequest, read only by new readers.
    const { estimate, stored, request } = await cardEstimate("gf-b1", { selectedNodeIds: [shots[0]!] }, { frameId: shots[0] });
    expect(stored).toBeUndefined();
    expect(request.canvas).toEqual({ canvasId: "gf-b1", frameId: shots[0] });
    // The default model, its level raised from 1k (1024 x 576) to 2k so the picture covers the frame.
    expect(estimate).toMatchObject({ model: "mock-image-1", resolution: "2k", aspect: "16:9", width: 2048, height: 1152, frame: { id: shots[0], width: 1920, height: 1080, crop: false, smaller: false } });
    const started = await run(runBody(request, estimate));
    expect(started.status).toBe(202);
    const job = started.body.job!;
    expect(job.nodeId).toBeNull();
    await settleJobs();
    const done = await getJob(job.id);
    expect(done).toMatchObject({ status: "success", frameId: shots[0], aspect: "16:9", landing: { placed: true, reason: null } });
    const item = getStore(fixtureScope()).getItem(job.itemId)!;
    if (item.kind !== "image") throw new Error("not an image");
    const [w, h] = [item.payload.width ?? 0, item.payload.height ?? 0];
    expect(w).toBeGreaterThanOrEqual(1920);
    expect(h).toBeGreaterThanOrEqual(1080);
    expect(w / h).toBeCloseTo(16 / 9, 2);
    const { kids, roots } = await onDoc("gf-b1", (doc) => ({ kids: frameChildren(doc, shots[0]!), roots: listItemNodes(doc).filter((n) => n.itemId === job.itemId) }));
    expect(kids[0]).toMatchObject({ type: "layer", itemId: job.itemId, name: "sb.still", width: 1920, height: 1080, fit: "cover" });
    expect(roots).toEqual([]);
  });

  it("B2: a second approval of the same estimate, after or at the same time, starts nothing new and spends nothing", async () => {
    const { shots } = await seed("gf-b2");
    process.env.STASH_MOCK_GEN_DELAY_MS = "300";
    const { estimate, request } = await toolEstimate("gf-b2", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    const body = runBody(request, estimate);
    const before = { spent: spent(), jobs: jobCount() };
    const [a, b] = await Promise.all([run(body), run(body)]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(b.body.job!.id).toBe(a.body.job!.id);
    const again = await run(body);
    expect(again.body.job!.id).toBe(a.body.job!.id);
    await settleJobs();
    const late = await run(body);
    expect(late.body.job!.id).toBe(a.body.job!.id);
    expect(jobCount()).toBe(before.jobs + 1);
    expect(spent()).toBe(before.spent + estimate.credits);
  });

  it("B3: a failed job leaves the frame exactly as it was and says so", async () => {
    const { shots } = await seed("gf-b3");
    process.env.STASH_MOCK_GEN_FAIL = "provider_error";
    const { estimate, request } = await toolEstimate("gf-b3", { selectedNodeIds: [shots[1]] }, { frameId: shots[1] });
    const at = await frameSnapshot("gf-b3", shots[1]!);
    const before = { spent: spent(), items: itemCount(), roots: await onDoc("gf-b3", (doc) => listItemNodes(doc).length) };
    const { body } = await run(runBody(request, estimate));
    await settleJobs();
    const done = await getJob(body.job!.id);
    expect(done).toMatchObject({ status: "failure", errorCode: "provider_error", landing: { placed: false, reason: expect.stringMatching(/frame was left as it was/) } });
    expect(await frameSnapshot("gf-b3", shots[1]!)).toBe(at);
    // Nothing saved, nothing placed, the reservation refunded (the mock failed before any result).
    expect(getStore(fixtureScope()).getItem(done.itemId)).toBeNull();
    expect(itemCount()).toBe(before.items);
    expect(await onDoc("gf-b3", (doc) => listItemNodes(doc).length)).toBe(before.roots);
    expect(spent()).toBe(before.spent);
  });

  it("B4: a frame deleted, or locked, before landing gives 'made, not placed'; the item is in the library; the frame is not made again", async () => {
    const { shots } = await seed("gf-b4");
    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const one = await toolEstimate("gf-b4", { selectedNodeIds: shots }, { frameId: shots[0] });
    const two = await toolEstimate("gf-b4", { selectedNodeIds: shots }, { frameId: shots[1] });
    const a = (await run(runBody(one.request, one.estimate))).body.job!;
    const b = (await run(runBody(two.request, two.estimate))).body.job!;
    await onDoc("gf-b4", (doc) => {
      remove(doc, [shots[0]!], LOCAL);
      setLocked(doc, [shots[1]!], true, LOCAL);
    });
    await settleJobs();
    for (const [job, why] of [[a, /not on this canvas/], [b, /locked/]] as const) {
      const done = await getJob(job.id);
      expect(done).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(why) } });
      expect(getStore(fixtureScope()).getItem(job.itemId)).toBeTruthy();
    }
    const after = await onDoc("gf-b4", (doc) => ({ gone: getFrame(doc, shots[0]!), kids: frameChildren(doc, shots[1]!), roots: listItemNodes(doc).filter((n) => n.itemId === a.itemId || n.itemId === b.itemId) }));
    expect(after.gone).toBeNull();
    expect(after.kids).toEqual([]);
    expect(after.roots).toEqual([]);
  });

  describe("B5: refused before any spend", () => {
    it("a site page view and a built site frame", async () => {
      const { view, site } = await seed("gf-b5a");
      const before = { spent: spent(), jobs: jobCount() };
      await expect(toolEstimate("gf-b5a", { selectedNodeIds: [view] }, { frameId: view })).rejects.toThrow(/page view of a site.*site tools/);
      await expect(toolEstimate("gf-b5a", { selectedNodeIds: [site] }, { frameId: site })).rejects.toThrow(/site frame.*site tools/);
      // The route refuses them too, whoever asks.
      const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "x", canvas: { canvasId: "gf-b5a", frameId: view } }));
      expect(res.status).toBe(422);
      expect(spent()).toBe(before.spent);
      expect(jobCount()).toBe(before.jobs);
    });

    it("a frame the chat neither made nor has selected", async () => {
      const { shots } = await seed("gf-b5b");
      const before = { spent: spent(), jobs: jobCount() };
      await expect(toolEstimate("gf-b5b", { selectedNodeIds: [] }, { frameId: shots[0] })).rejects.toThrow(/select/i);
      // Selecting a sibling does not cover it.
      await expect(toolEstimate("gf-b5b", { selectedNodeIds: [shots[1]] }, { frameId: shots[0] })).rejects.toThrow(/select/i);
      expect(spent()).toBe(before.spent);
      expect(jobCount()).toBe(before.jobs);
    });

    it("a second job for a frame slot that has one open", async () => {
      const { shots } = await seed("gf-b5c");
      process.env.STASH_MOCK_GEN_DELAY_MS = "400";
      const one = await toolEstimate("gf-b5c", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
      const two = await toolEstimate("gf-b5c", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
      expect(two.estimate.approvalKey).not.toBe(one.estimate.approvalKey);
      expect((await run(runBody(one.request, one.estimate))).status).toBe(202);
      const before = { spent: spent(), jobs: jobCount() };
      const second = await run(runBody(two.request, two.estimate));
      expect(second.status).toBe(409);
      expect(second.body.error).toMatch(/already being made/);
      await expect(toolEstimate("gf-b5c", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] })).rejects.toThrow(/already being made/);
      expect(spent()).toBe(before.spent);
      expect(jobCount()).toBe(before.jobs);
    });

    it("an approval whose frame target was dropped or swapped", async () => {
      const { shots, plain, twin } = await seed("gf-b5d");
      const { estimate, request } = await toolEstimate("gf-b5d", { selectedNodeIds: shots }, { frameId: shots[0] });
      const before = { spent: spent(), jobs: jobCount() };
      const body = runBody(request, estimate)!;
      const dropped = await run({ ...body, canvas: { canvasId: "gf-b5d" } });
      const swapped = await run({ ...body, canvas: { canvasId: "gf-b5d", frameId: shots[1] } });
      const keyless = await run({ ...body, approved: { ...body.approved, key: undefined } });
      // A twin frame passes the price and frame-state checks; only the approval's target refuses it.
      const p = await toolEstimate("gf-b5d", { selectedNodeIds: [plain, twin] }, { frameId: plain });
      const twinRun = await run({ ...runBody(p.request, p.estimate)!, canvas: { canvasId: "gf-b5d", frameId: twin } });
      for (const r of [dropped, swapped, keyless, twinRun]) {
        expect(r.status).toBe(409);
        expect(r.body.code).toBe("estimate_changed");
      }
      expect(spent()).toBe(before.spent);
      expect(jobCount()).toBe(before.jobs);
    });
  });

  it("B5: a frameId with no canvas open in the tool is refused, not passed on unchecked", async () => {
    const { shots } = await seed("gf-b5e");
    const before = { spent: spent(), jobs: jobCount() };
    await expect(toolEstimate("gf-b5e", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] }, { noCanvas: true })).rejects.toThrow(/canvas conversation/);
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
  });

  it("B5: a frame resized, or moved to another make, between the estimate and Run is refused at Run, before any spend", async () => {
    const { shots } = await seed("gf-b5f");
    const one = await toolEstimate("gf-b5f", { selectedNodeIds: shots }, { frameId: shots[0] });
    const two = await toolEstimate("gf-b5f", { selectedNodeIds: shots }, { frameId: shots[1] });
    await onDoc("gf-b5f", (doc) => {
      doc.transact(() => (doc.getMap("artboards").get(shots[0]!) as Y.Map<unknown>).set("width", 1000), LOCAL);
      doc.transact(() => (doc.getMap("artboards").get(shots[1]!) as Y.Map<unknown>).set("makeId", "m_" + "3".repeat(32)), LOCAL);
    });
    const at = await frameSnapshot("gf-b5f", shots[1]!);
    const before = { spent: spent(), jobs: jobCount() };
    for (const e of [one, two]) {
      const r = await run(runBody(e.request, e.estimate));
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("estimate_changed");
    }
    await settleJobs();
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
    expect(await frameSnapshot("gf-b5f", shots[1]!)).toBe(at);
  });

  it("B2: after a restart (approvals in memory gone) a second approval returns the job it started, and spends nothing", async () => {
    const { shots } = await seed("gf-b2r");
    const { estimate, request } = await toolEstimate("gf-b2r", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    const body = runBody(request, estimate);
    const first = (await run(body)).body.job!;
    await settleJobs();
    (globalThis as Record<symbol, { approvals: Map<string, unknown> }>)[Symbol.for("stash.gen-approvals")]!.approvals.clear();
    const before = { spent: spent(), jobs: jobCount() };
    const again = await run(body);
    expect(again.status).toBe(202);
    expect(again.body.job!.id).toBe(first.id);
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
  });

  it("no sync server: the estimate is refused (503) and a job whose landing cannot reach it is made, not placed", { timeout: 40_000 }, async () => {
    const { shots } = await seed("gf-sync");
    const live = process.env.STASH_SYNC_URL;
    const before = { spent: spent(), jobs: jobCount() };
    try {
      process.env.STASH_SYNC_URL = "ws://127.0.0.1:9";
      const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "x", canvas: { canvasId: "gf-sync", frameId: shots[0] } }));
      expect(res.status).toBe(503);
      expect(spent()).toBe(before.spent);
      expect(jobCount()).toBe(before.jobs);
    } finally {
      process.env.STASH_SYNC_URL = live;
    }
    process.env.STASH_MOCK_GEN_DELAY_MS = "400";
    const { estimate, request } = await toolEstimate("gf-sync", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    const { body } = await run(runBody(request, estimate));
    process.env.STASH_SYNC_URL = "ws://127.0.0.1:9";
    try {
      await settleJobs();
    } finally {
      process.env.STASH_SYNC_URL = live;
    }
    const done = await getJob(body.job!.id);
    expect(done).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(/not reachable/) } });
    expect(getStore(fixtureScope()).getItem(done.itemId)).toBeTruthy();
    expect(await onDoc("gf-sync", (doc) => listItemNodes(doc).filter((n) => n.itemId === done.itemId))).toEqual([]);
  });

  it("B6: with no frameId the result lands beside the selection, at its own aspect, not as a 512 px square", async () => {
    const { loose } = await seed("gf-b6");
    const { estimate, stored, request } = await cardEstimate("gf-b6", { selectedNodeIds: [loose] }, {});
    expect(request.canvas?.frameId).toBeUndefined();
    // The stored card keeps an old-release shape: "beside" is already a centre x, with no align field.
    expect(OldCanvasTarget.safeParse(stored!.canvas).success).toBe(true);
    const { body } = await run(runBody(request, estimate));
    await settleJobs();
    const job = await getJob(body.job!.id);
    expect(job.status).toBe("success");
    const item = getStore(fixtureScope()).getItem(job.itemId)!;
    if (item.kind !== "image") throw new Error("not an image");
    const { node, sel } = await onDoc("gf-b6", (doc) => ({ node: listItemNodes(doc).find((n) => n.itemId === job.itemId)!, sel: listItemNodes(doc).find((n) => n.id === loose)! }));
    expect(node.width / node.height).toBeCloseTo((item.payload.width ?? 0) / (item.payload.height ?? 1), 2);
    expect([node.width, node.height]).not.toEqual([512, 512]);
    // Beside: the same row as the selection, clear of it, within one node width of its edge.
    expect(Math.abs(node.top - sel.top)).toBeLessThan(sel.height);
    const gap = node.left - node.width / 2 - (sel.left + sel.width / 2);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(node.width);
  });

  it("B8: the job row and the item keep the request: prompt, model, level, aspect, sources, frame, quoted and charged credits", async () => {
    const { shots } = await seed("gf-b8");
    const { estimate, request } = await toolEstimate("gf-b8", { selectedNodeIds: [shots[0]] }, { frameId: shots[0] });
    const { body } = await run(runBody(request, estimate));
    await settleJobs();
    const row = agentStore(fixtureScope()).getJob(body.job!.id)!;
    expect(row).toMatchObject({
      prompt: "a wide desert road at dawn",
      model: "mock-image-1",
      resolution: "2k",
      aspect: "16:9",
      sources: [],
      canvasId: "gf-b8",
      frameId: shots[0],
      width: 2048,
      height: 1152,
      credits: estimate.credits,
      approvedCredits: estimate.credits,
      chargedCredits: estimate.credits,
      approvalKey: estimate.approvalKey,
    });
    expect(estimate.credits).toBeGreaterThan(0);
    const item = getStore(fixtureScope()).getItem(row.itemId)!;
    expect(item.provenance.generation).toMatchObject({
      jobId: row.id,
      prompt: "a wide desert road at dawn",
      model: "mock-image-1",
      resolution: "2k",
      aspect: "16:9",
      sourceItemIds: [],
      canvasId: "gf-b8",
      frameId: shots[0],
      quotedCredits: estimate.credits,
      chargedCredits: estimate.credits,
    });
  });
});

// ---- Fix batch 1 (review of 88847543). Each test fails by assertion on that head.

const BOOK_KEY = Symbol.for("stash.gen-approvals");
const quoteOf = (key: string) => (globalThis as Record<symbol, { approvals: Map<string, Record<string, unknown>> }>)[BOOK_KEY]!.approvals.get(key);
const routeEstimate = async (body: Record<string, unknown>, runId?: string) => {
  const req = post("/api/generate/estimate", { mode: "generate", prompt: "a wide desert road at dawn", ...body });
  if (runId) req.headers.set("x-stash-agent-run", runId);
  const res = await estimateRoute.POST(req);
  return { status: res.status, body: (await res.json()) as { estimate?: GenEstimate; error?: string; code?: string } };
};
const keyStatus = async (key: string) => {
  const res = await jobRoute.GET(new Request(`${BASE}/api/generate/${key}`), { params: Promise.resolve({ jobId: key }) });
  return { status: res.status, body: (await res.json()) as { key?: { status: string; job?: GenJob } } };
};

describe("fix batch 1", () => {
  it("B-01: a Run whose tuple, request or maxCredits differs from the quote of its key is refused, even when it matches current pricing", async () => {
    const { shots } = await seed("gf-fb01");
    const one = await toolEstimate("gf-fb01", { selectedNodeIds: shots }, { frameId: shots[0] });
    // What a 4k card would show for the same frame: a real price the server gives now, but not this key's quote.
    const big = await toolEstimate("gf-fb01", { selectedNodeIds: shots }, { frameId: shots[1], resolution: "4k" });
    expect(big.estimate.credits).not.toBe(one.estimate.credits);
    const body = runBody(one.request, one.estimate)!;
    const before = { spent: spent(), jobs: jobCount() };
    const swapped = await run({ ...body, resolution: "4k", maxCredits: big.estimate.credits, approved: { ...body.approved, resolution: "4k", credits: big.estimate.credits } });
    const higherCap = await run({ ...body, maxCredits: body.maxCredits + 3 });
    const otherPrompt = await run({ ...body, prompt: "a different picture" });
    for (const r of [swapped, higherCap, otherPrompt]) {
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("estimate_changed");
    }
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
    // The quote itself still runs.
    expect((await run(body)).status).toBe(202);
    await settleJobs();
    expect(jobCount()).toBe(before.jobs + 1);
    expect(spent()).toBe(before.spent + one.estimate.credits);
  });

  it("B-02: a frame estimate in a live run is refused at the route for a frame the run neither made nor has selected, another canvas, or a dead run", async () => {
    const { shots } = await seed("gf-fb02");
    const before = { spent: spent(), jobs: jobCount() };
    const target = (frameId: string) => ({ canvas: { canvasId: "gf-fb02", frameId } });
    const unselected = await routeEstimate(target(shots[0]!), liveRun("gf-fb02", []).runId);
    const sibling = await routeEstimate(target(shots[0]!), liveRun("gf-fb02", [shots[1]!]).runId);
    const otherCanvas = await routeEstimate(target(shots[0]!), liveRun("gf-fb02-other", [shots[0]!]).runId);
    const deadRun = await routeEstimate(target(shots[0]!), `r_${"0".repeat(32)}`);
    expect([unselected, sibling, otherCanvas, deadRun].map((r) => r.status)).toEqual([403, 403, 403, 403]);
    for (const r of [unselected, sibling, otherCanvas, deadRun]) expect(r.body.estimate).toBeUndefined();
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
  });

  it("B-02: a selected frame or one the run made is priced for the run; the owner's estimate is the owner's", async () => {
    const { shots } = await seed("gf-fb02b");
    const own = await onDoc("gf-fb02b", (doc) => createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 6000, width: 1080, height: 1350, name: "Agent frame" }, "agent:chat"));
    const target = (frameId: string) => ({ canvas: { canvasId: "gf-fb02b", frameId } });
    const selected = await routeEstimate(target(shots[0]!), liveRun("gf-fb02b", [shots[0]!]).runId);
    expect(selected.status).toBe(200);
    expect(quoteOf(selected.body.estimate!.approvalKey!)).toMatchObject({ authority: "run" });
    expect((await routeEstimate(target(own), liveRun("gf-fb02b", []).runId)).status).toBe(200);
    const owner = await routeEstimate(target(shots[0]!));
    expect(owner.status).toBe(200);
    expect(quoteOf(owner.body.estimate!.approvalKey!)).toMatchObject({ authority: "owner" });
  });

  it("B-03: a still replaced with setShotStill (same slot id) while the job runs: made, not placed; image B stays; the item is in the library", async () => {
    const { shots, plain } = await seed("gf-fb03");
    // Two real image items: one in the shot (image A), one in the plain frame (image B).
    const a = await toolEstimate("gf-fb03", { selectedNodeIds: shots }, { frameId: shots[0] });
    const b = await toolEstimate("gf-fb03", { selectedNodeIds: [plain] }, { frameId: plain, prompt: "image b" });
    const [jobA, jobB] = [(await run(runBody(a.request, a.estimate))).body.job!, (await run(runBody(b.request, b.estimate))).body.job!];
    await settleJobs();
    expect((await getJob(jobA.id)).landing?.placed).toBe(true);
    const itemB = getStore(fixtureScope()).getItem(jobB.itemId)!;
    process.env.STASH_MOCK_GEN_DELAY_MS = "500";
    const c = await toolEstimate("gf-fb03", { selectedNodeIds: shots }, { frameId: shots[0], prompt: "image c" });
    const jobC = (await run(runBody(c.request, c.estimate))).body.job!;
    const swap = await onDoc("gf-fb03", (doc) => setShotStill(doc, SB, shots[0]!, itemB as never, null, LOCAL));
    expect(swap.ok).toBe(true);
    await settleJobs();
    const done = await getJob(jobC.id);
    expect(done).toMatchObject({ status: "success", landing: { placed: false, reason: expect.stringMatching(/^made, not placed: .*changed after the approval/) } });
    expect(getStore(fixtureScope()).getItem(jobC.itemId)).toBeTruthy();
    const kids = await onDoc("gf-fb03", (doc) => frameChildren(doc, shots[0]!).map((n) => (n as { itemId?: string }).itemId));
    expect(kids).toEqual([itemB.id]);
  });

  it("B-05: a re-price names the key it replaces: refused when that key has a job, and only one tab gets a runnable key; key status is job, unused, replaced or unknown", async () => {
    const { shots } = await seed("gf-fb05");
    const one = await toolEstimate("gf-fb05", { selectedNodeIds: shots }, { frameId: shots[0] });
    const k1 = one.estimate.approvalKey!;
    const job = (await run(runBody(one.request, one.estimate))).body.job!;
    await settleJobs();
    const before = { spent: spent(), jobs: jobCount() };
    // A card whose key has a job is never priced again as the same card.
    const again = await routeEstimate({ canvas: { canvasId: "gf-fb05", frameId: shots[0] }, replaces: k1 });
    expect(again.status).toBe(409);
    expect(again.body.estimate).toBeUndefined();
    // Two tabs re-price one unused card: the first gets the new key, the second is refused, the old key runs nothing.
    const two = await toolEstimate("gf-fb05", { selectedNodeIds: shots }, { frameId: shots[1] });
    const k2 = two.estimate.approvalKey!;
    const tabA = await routeEstimate({ canvas: { canvasId: "gf-fb05", frameId: shots[1] }, replaces: k2 });
    const tabB = await routeEstimate({ canvas: { canvasId: "gf-fb05", frameId: shots[1] }, replaces: k2 });
    expect([tabA.status, tabB.status]).toEqual([200, 409]);
    const old = await run(runBody(two.request, two.estimate));
    expect(old.status).toBe(409);
    expect(spent()).toBe(before.spent);
    expect(jobCount()).toBe(before.jobs);
    // What a card from history reads before it offers Run.
    expect((await keyStatus(k1)).body.key).toMatchObject({ status: "job", job: { id: job.id } });
    expect((await keyStatus(k2)).body.key).toEqual({ status: "replaced" });
    expect((await keyStatus(tabA.body.estimate!.approvalKey!)).body.key).toEqual({ status: "unused" });
    expect((await keyStatus(`a_${"e".repeat(32)}`)).body.key).toEqual({ status: "unknown" });
    // After a restart the used key still reads as its job.
    (globalThis as Record<symbol, { approvals: Map<string, unknown> }>)[BOOK_KEY]!.approvals.clear();
    expect((await keyStatus(k1)).body.key).toMatchObject({ status: "job", job: { id: job.id } });
  });

  it("V-01: K0 re-priced to K1, K1 run, the whole book reset: K0 reads unknown and runs nothing; one job, one charge", async () => {
    const { shots } = await seed("gf-v01");
    const target = { canvas: { canvasId: "gf-v01", frameId: shots[0] } };
    const k0 = (await routeEstimate(target)).body.estimate!;
    const k1 = (await routeEstimate({ ...target, replaces: k0.approvalKey })).body.estimate!;
    const body = (e: GenEstimate) => runBody({ mode: "generate", prompt: "a wide desert road at dawn", sources: [], ...target }, e);
    const before = { spent: spent(), jobs: jobCount() };
    const job = (await run(body(k1))).body.job!;
    await settleJobs();
    // A reload in the same process: the K0 card reads the job its re-price ran (no Run).
    expect((await keyStatus(k0.approvalKey!)).body.key).toMatchObject({ status: "job", job: { id: job.id } });
    // A restart: approvals, retired keys and every other entry of the in-memory book are gone.
    delete (globalThis as Record<symbol, unknown>)[BOOK_KEY];
    expect((await keyStatus(k0.approvalKey!)).body.key).toEqual({ status: "unknown" });
    expect((await run(body(k0))).status).toBe(409);
    expect(jobCount()).toBe(before.jobs + 1);
    expect(spent()).toBe(before.spent + k1.credits);
  });

  it("V-01b: after a restart a tab still showing K0 cannot re-price it: the unknown key is refused, no new key, no job", async () => {
    const { shots } = await seed("gf-v01b");
    const target = { canvas: { canvasId: "gf-v01b", frameId: shots[0] } };
    const k0 = (await routeEstimate(target)).body.estimate!;
    const k1 = (await routeEstimate({ ...target, replaces: k0.approvalKey })).body.estimate!;
    const body = (e: GenEstimate) => runBody({ mode: "generate", prompt: "a wide desert road at dawn", sources: [], ...target }, e);
    const before = { spent: spent(), jobs: jobCount() };
    await run(body(k1));
    await settleJobs();
    delete (globalThis as Record<symbol, unknown>)[BOOK_KEY];
    const stale = await routeEstimate({ ...target, replaces: k0.approvalKey });
    expect(stale.status).toBe(409);
    expect(stale.body.estimate).toBeUndefined();
    expect(jobCount()).toBe(before.jobs + 1);
    expect(spent()).toBe(before.spent + k1.credits);
  });

  it("V-02: tab A re-prices K0 to K1 on a plain frame (no make); tab B cannot run or re-price K0; A's Run of K1 is the one job and charge", async () => {
    const { plain } = await seed("gf-v02");
    const target = { canvas: { canvasId: "gf-v02", frameId: plain } };
    const k0 = (await routeEstimate(target)).body.estimate!;
    const body = (e: GenEstimate) => runBody({ mode: "generate", prompt: "a wide desert road at dawn", sources: [], ...target }, e);
    const before = { spent: spent(), jobs: jobCount() };
    const tabA = await routeEstimate({ ...target, replaces: k0.approvalKey });
    expect(tabA.status).toBe(200);
    const k1 = tabA.body.estimate!;
    // Tab B loads the K0 card: what it reads, and what the server gives it if it tried anyway.
    expect((await keyStatus(k0.approvalKey!)).body.key).toEqual({ status: "replaced" });
    expect((await routeEstimate({ ...target, replaces: k0.approvalKey })).status).toBe(409);
    expect((await run(body(k0))).status).toBe(409);
    const first = await run(body(k1));
    expect(first.status).toBe(202);
    await settleJobs();
    // Run pressed again on A's card: the same job, no second one.
    expect((await run(body(k1))).body.job?.id).toBe(first.body.job!.id);
    await settleJobs();
    expect(jobCount()).toBe(before.jobs + 1);
    expect(spent()).toBe(before.spent + k1.credits);
  });

  it("B-06: a frame card stores no legacy runnable request; its full request is in frameRequest", async () => {
    const { shots } = await seed("gf-fb06");
    const { card } = await cardEstimate("gf-fb06", { selectedNodeIds: [shots[0]!] }, { frameId: shots[0] });
    expect(card.request).toBeUndefined();
    // The card names the frame it lands in, from the server's estimate.
    expect(card.estimate.frame).toMatchObject({ id: shots[0], name: "Shot 1" });
    expect(card.frameRequest).toMatchObject({ mode: "generate", prompt: "a wide desert road at dawn", canvas: { canvasId: "gf-fb06", frameId: shots[0] } });
  });

  it("W-06: a re-price after the frame grew raises a defaulted level and keeps a named one", async () => {
    const { plain } = await seed("gf-w06");
    const small = await toolEstimate("gf-w06", { selectedNodeIds: [plain] }, { frameId: plain });
    const named = await toolEstimate("gf-w06", { selectedNodeIds: [plain] }, { frameId: plain, resolution: small.estimate.resolution });
    await onDoc("gf-w06", (doc) => doc.transact(() => {
      const m = doc.getMap("artboards").get(plain) as Y.Map<unknown>;
      m.set("width", 3000);
      m.set("height", 3750);
    }, LOCAL));
    const reprice = (e: typeof small) => routeEstimate({ canvas: { canvasId: "gf-w06", frameId: plain }, model: e.estimate.model, resolution: e.estimate.resolution, replaces: e.estimate.approvalKey });
    const raised = await reprice(small);
    const kept = await reprice(named);
    expect([raised.status, kept.status]).toEqual([200, 200]);
    expect(raised.body.estimate!.resolution).not.toBe(small.estimate.resolution);
    expect(kept.body.estimate!.resolution).toBe(small.estimate.resolution);
  });

  it("W-05 and W-04: provenance keeps each source with its part; the job and item keep the provider's charge and the real size", async () => {
    const { plain, twin } = await seed("gf-w05");
    const first = await toolEstimate("gf-w05", { selectedNodeIds: [plain] }, { frameId: plain });
    const src = (await run(runBody(first.request, first.estimate))).body.job!;
    await settleJobs();
    const sources = [{ itemId: src.itemId, part: "cover" }];
    const real = mockProvider.follow;
    // The provider returns a picture of another size than asked (a real provider's is measured from its bytes).
    const spy = vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => ({ ...(await real(id, input)), bytes: solidPng(800, 1000, [9, 9, 9]), width: 800, height: 1000, credits: 7 }));
    try {
      const e = await routeEstimate({ mode: "remix", prompt: "remix it", sources, canvas: { canvasId: "gf-w05", frameId: twin } });
      expect(e.status).toBe(200);
      const remix = { mode: "remix" as const, prompt: "remix it", sources, canvas: { canvasId: "gf-w05", frameId: twin } };
      const { body } = await run(runBody(remix, e.body.estimate!));
      await settleJobs();
      const row = agentStore(fixtureScope()).getJob(body.job!.id)!;
      expect(row).toMatchObject({ credits: e.body.estimate!.credits, chargedCredits: 7, resultWidth: 800, resultHeight: 1000, sizeNote: `asked ${row.width} × ${row.height} px, received 800 × 1000 px` });
      expect([row.width, row.height]).not.toEqual([800, 1000]);
      const item = getStore(fixtureScope()).getItem(row.itemId)!;
      expect(item.payload).toMatchObject({ width: 800, height: 1000 });
      expect(item.provenance.generation).toMatchObject({ sourceItemIds: [src.itemId], sources, quotedCredits: e.body.estimate!.credits, chargedCredits: 7 });
    } finally {
      spy.mockRestore();
    }
  });
});
