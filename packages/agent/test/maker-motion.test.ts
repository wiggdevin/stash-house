/** Motion maker handlers against a real Y doc and a stubbed loopback API (the M2 render route is a stub here). */
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake, setLocked } from "@stash/doc";
import { AgentToolNameSchema, ChatEventSchema, MOTION_MAKER_TOOL_INPUTS, TOOL_RESULT_ITEMS_MAX, ToolResultItemSchema } from "@stash/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeStateAsUpdate, type Doc } from "yjs";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";
// After tools: maker/motion and tools import each other, and tools must load first.
import { motionRenderWait } from "../src/maker/motion";

const MAKE = "m_" + "a".repeat(32);
const JOB = "r_" + "b".repeat(32);
const AGENT = "agent:chat" as const;
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
interface Call {
  path: string;
  method: string;
  body: any;
}
type Route = (c: Call) => [number, unknown];

function makeCtx(canvas: Doc, routes: Record<string, Route> = {}, selected: string[] = []) {
  const calls: Call[] = [];
  let flushes = 0;
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) }),
    canvas,
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
    async flush() {
      flushes++;
    },
    async api(path, init) {
      const method = init?.method ?? "GET";
      const c: Call = { path, method, body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const r = routes[`${method} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls, flushes: () => flushes };
}
const parse = (s: unknown) => {
  const str = s as string;
  expect(str.startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(str.slice(UNTRUSTED_PREFIX.length + 1));
};
const input = <K extends keyof typeof MOTION_MAKER_TOOL_INPUTS>(k: K, v: unknown) => MOTION_MAKER_TOOL_INPUTS[k].parse(v) as never;

/** A motion frame with two text layers, made by `by` (the user unless given). */
function seed(by: "local-user" | typeof AGENT = "local-user") {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, by);
  const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, by);
  const b = addText(doc, { frameId, text: "Subline", width: 400, height: 40, y: 120 }, by);
  const anim = (id: string) => frameChildren(doc, frameId).find((n) => n.id === id)?.anim ?? null;
  return { doc, frameId, a, b, anim };
}

const job = (status: string, progress = 0, error: string | null = null) => ({ id: JOB, makeId: MAKE, status, progress, error, createdAt: "t", updatedAt: "t" });
const rstate = (j: unknown, output: unknown = null) => ({ job: j, outputJobId: output ? JOB : null, output, fingerprint: "abcd1234" });
const makeRow = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "motion", title: "Promo", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });

beforeEach(() => {
  motionRenderWait.pollMs = 5;
  motionRenderWait.maxMs = 2_000;
});

describe("animate_nodes", () => {
  it("sets a selected frame to 10 seconds without changing its layers", async () => {
    const s = seed();
    const { ctx, flushes } = makeCtx(s.doc, {}, [s.frameId]);
    const before = frameChildren(s.doc, s.frameId);
    const out = parse(await H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, durationS: 10 })));
    expect(getFrame(s.doc, s.frameId)?.durationS).toBe(10);
    expect(out.durationS).toBe(10);
    expect(parse(await H.get_canvas(ctx, {})).frames[0].durationS).toBe(10);
    expect(frameChildren(s.doc, s.frameId)).toEqual(before);
    expect(flushes()).toBe(1);
    for (const durationS of [0.4, 16]) {
      expect(() => input("animate_nodes", { frameId: s.frameId, durationS })).toThrow(/0\.5.*15/);
    }
  });

  it("requires frame permission for length and checks all layers before changing it", async () => {
    const s = seed();
    const edit = { frameId: s.frameId, durationS: 10, preset: "fade-up", nodeIds: [s.a] };
    const before = getFrame(s.doc, s.frameId);
    await expect(H.animate_nodes(makeCtx(s.doc, {}, [s.a]).ctx, input("animate_nodes", edit))).rejects.toThrow(/not selected/);
    expect(s.anim(s.a)).toBeNull();
    const { ctx } = makeCtx(s.doc, {}, [s.frameId]);
    setLocked(s.doc, [s.b], true, "local-user");
    await expect(H.animate_nodes(ctx, input("animate_nodes", { ...edit, nodeIds: [s.a, s.b] }))).rejects.toThrow(/locked/);
    expect(getFrame(s.doc, s.frameId)).toEqual(before);
    expect(s.anim(s.a)).toBeNull();
    const out = parse(await H.animate_nodes(ctx, input("animate_nodes", edit)));
    expect(out.durationS).toBe(10);
    expect(s.anim(s.a)).not.toBeNull();
  });

  it("applies a preset with a stagger to the agent's own frame, in one transaction, then flushes", async () => {
    const s = seed(AGENT);
    const { ctx, flushes } = makeCtx(s.doc);
    let tx = 0;
    s.doc.on("afterTransaction", (t) => t.origin === AGENT && tx++);
    const out = parse(await H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: [s.a, s.b], stagger: 0.1 })));
    expect(tx).toBe(1);
    expect(flushes()).toBe(1);
    expect(s.anim(s.a)!.length).toBeGreaterThan(0);
    // The second node starts one stagger later.
    expect(Math.min(...s.anim(s.b)!.map((x) => x.t))).toBeCloseTo(Math.min(...s.anim(s.a)!.map((x) => x.t)) + 0.1);
    expect(out.nodes.map((n: { nodeId: string }) => n.nodeId)).toEqual([s.a, s.b]);
    expect(out.warning).toBeUndefined();
  });

  it("refuses a stagger that pushes a later layer past the step start cap, and changes nothing (3z B3)", async () => {
    const s = seed(AGENT);
    const ids = [s.a, s.b];
    for (let i = 0; i < 8; i++) ids.push(addText(s.doc, { frameId: s.frameId, text: `Row ${i}`, width: 200, height: 30, y: 160 + i * 20 }, AGENT));
    const before = encodeStateAsUpdate(s.doc);
    const { ctx } = makeCtx(s.doc);
    // Valid input: 10 nodes, stagger 2 s. Node 9 would start at 18 s, past the 15 s cap.
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: ids, stagger: 2 }))).rejects.toThrow(/stagger|15/);
    expect(Buffer.from(encodeStateAsUpdate(s.doc)).equals(Buffer.from(before))).toBe(true);
    expect(s.anim(s.a)).toBeNull();
  });

  it("writes explicit steps on a selected user layer and warns when they run past the frame's end", async () => {
    const s = seed();
    const { ctx } = makeCtx(s.doc, {}, [s.a]);
    const steps = [{ prop: "opacity", from: 0, to: 1, t: 4.5, dur: 1, ease: "linear" }];
    const out = parse(await H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, set: [{ nodeId: s.a, steps }] })));
    expect(s.anim(s.a)).toEqual(steps);
    expect(out.nodes[0].endsAtS).toBe(5.5);
    expect(out.warning).toMatch(/after the frame ends/);
  });

  it("refuses a user layer that is neither selected nor in a selected frame, and writes nothing", async () => {
    const s = seed();
    const { ctx } = makeCtx(s.doc, {}, [s.a]);
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: [s.a, s.b] }))).rejects.toThrow(/not made by this agent/);
    expect(s.anim(s.a)).toBeNull();
  });

  it("lets a selected frame cover its layers, but never a locked one", async () => {
    const s = seed();
    const { ctx } = makeCtx(s.doc, {}, [s.frameId]);
    parse(await H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "scale-pop", nodeIds: [s.a] })));
    expect(s.anim(s.a)).not.toBeNull();
    setLocked(s.doc, [s.b], true, "local-user");
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: [s.b] }))).rejects.toThrow(/locked/);
    expect(s.anim(s.b)).toBeNull();
  });

  it("refuses a node outside the frame, a duplicate and a non-motion frame", async () => {
    const s = seed(AGENT);
    const other = createFrame(s.doc, { makeType: "ad", width: 400, height: 400, x: 900, y: 0 }, AGENT);
    const stray = addText(s.doc, { frameId: other, text: "x", width: 50, height: 20 }, AGENT);
    const { ctx } = makeCtx(s.doc);
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: [stray] }))).rejects.toThrow(/not a layer/);
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: s.frameId, preset: "fade-up", nodeIds: [s.a, s.a] }))).rejects.toThrow(/twice/);
    await expect(H.animate_nodes(ctx, input("animate_nodes", { frameId: other, preset: "fade-up", nodeIds: [stray] }))).rejects.toThrow(/not a motion frame/);
  });
});

describe("render_motion", () => {
  it("rejects a superseded render instead of returning the replacement film", async () => {
    const s = seed(AGENT);
    let polls = 0;
    const { ctx } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [200, polls++ === 0
        ? rstate(job("running"), { url: "/previous.mp4" })
        : rstate({ ...job("done"), id: "r_" + "c".repeat(32) }, { url: "/replacement.mp4" })],
    });
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/superseded/);
  });

  it("refuses a finished job paired with another output", async () => {
    const s = seed(AGENT);
    let polls = 0;
    const { ctx } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [200, polls++ === 0
        ? rstate(job("running"))
        : { ...rstate(job("done"), { url: "/previous.mp4" }), outputJobId: "r_" + "c".repeat(32) }],
    });
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/unavailable/);
  });

  it.each(["same", "replacement"])("never attaches the previous film with the %s job still running at timeout", async (which) => {
    const s = seed(AGENT);
    let polls = 0;
    const { ctx } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => {
        if (polls++ === 0) return [200, rstate(job("running"))];
        vi.setSystemTime(Date.now() + motionRenderWait.maxMs);
        const id = which === "same" ? JOB : "r_" + "c".repeat(32);
        return [200, { ...rstate({ ...job("running"), id }, { url: "/previous.mp4" }), outputJobId: "r_" + "d".repeat(32) }];
      },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const result = H.render_motion(ctx, input("render_motion", { frameId: s.frameId }));
      if (which === "replacement") await expect(result).rejects.toThrow(/superseded/);
      else expect(parse(await result)).toMatchObject({ job: { id: JOB, status: "running" }, output: null });
      expect(polls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stored result readable by 54c3d1a7, which drops motionRender", () => {
    const oldResult = z.object({
      type: z.literal("tool_result"),
      callId: z.string(),
      name: AgentToolNameSchema,
      ok: z.boolean(),
      summary: z.string(),
      error: z.string().nullable(),
      items: z.array(ToolResultItemSchema).max(TOOL_RESULT_ITEMS_MAX).optional(),
    });
    const line = { type: "tool_result", callId: "film", name: "render_motion", ok: true, summary: "MP4 ready", error: null };
    const motionRender = { makeId: MAKE, jobId: JOB };
    const stored = ChatEventSchema.parse({ ...line, motionRender });
    expect(stored).toHaveProperty("motionRender", motionRender);
    expect(oldResult.parse(stored)).toEqual(line);
  });

  it("relinks a frame whose make was deleted, then renders the new make (3z W7)", async () => {
    const s = seed(AGENT);
    const STALE = "m_" + "d".repeat(32);
    setFrameMake(s.doc, s.frameId, STALE, AGENT);
    const { ctx, calls } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [200, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })],
      [`POST /makes/${MAKE}/motion/render`]: () => [202, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })],
    });
    const out = parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId })));
    expect(out.makeId).toBe(MAKE);
    expect(getFrame(s.doc, s.frameId)?.makeId).toBe(MAKE);
    expect(calls.some((c) => c.path.includes(`/makes/${STALE}/motion`))).toBe(false);
  });

  it("creates the make, starts the render, polls to done and links the frame", async () => {
    const s = seed(AGENT);
    let polls = 0;
    const { ctx, calls } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => (polls++ === 0 ? [200, rstate(null)] : polls < 3 ? [200, rstate(job("running", 0.5))] : [200, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1234 })]),
      [`POST /makes/${MAKE}/motion/render`]: () => [202, rstate(job("queued"))],
    });
    const out = parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId })));
    expect(calls.find((c) => c.path === "/makes")!.body).toMatchObject({ frameId: s.frameId, makeType: "motion" });
    expect(out.job.status).toBe("done");
    expect(out.output).toEqual({ url: "/m.mp4", width: 640, height: 360, bytes: 1234 });
    expect(ctx.budget.maker?.renders).toBe(1);
    expect(getFrame(s.doc, s.frameId)?.makeId).toBe(MAKE);
  });

  it("refunds the render slot when the route is not built yet (501) and says so", async () => {
    const s = seed(AGENT);
    const { ctx } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [501, { error: "not built" }],
    });
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/not available in this build yet/);
    expect(ctx.budget.maker?.renders ?? 0).toBe(0);
  });

  it("joins a running render without counting a second one", async () => {
    const s = seed(AGENT);
    let polls = 0;
    const { ctx, calls } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => (polls++ < 2 ? [200, rstate(job("running", 0.3))] : [200, rstate(job("failed", 0.3, "edited during render"))]),
    });
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/edited during render/);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/motion/render"))).toBe(false);
    expect(ctx.budget.maker?.renders ?? 0).toBe(0);
  });

  it("a follow-up call waits on the running render even when the run has used its renders cap (audit 2026-12-15)", async () => {
    const s = seed(AGENT);
    setFrameMake(s.doc, s.frameId, MAKE, AGENT);
    let running = true;
    const { ctx, calls } = makeCtx(s.doc, {
      [`GET /makes/${MAKE}/motion/render`]: () => [200, running ? rstate(job("running", 0.5)) : rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })],
    });
    ctx.budget.maker = { renders: 2 };
    motionRenderWait.maxMs = 0;
    const out = parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId })));
    expect(out.job.status).toBe("running");
    // The render ends before the follow-up call: the follow-up gets its MP4 (review round 1, WARN 3).
    running = false;
    const done = parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId })));
    expect(done.job.status).toBe("done");
    expect(done.output).toEqual({ url: "/m.mp4", width: 640, height: 360, bytes: 1 });
    // That answer was the last one for that render: a new render is still refused at the cap.
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/renders limit/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(ctx.budget.maker?.renders).toBe(2);
  });

  it("under the cap, a follow-up for a render that ended between calls returns it and starts none (review round 1, WARN 3)", async () => {
    const s = seed(AGENT);
    let phase: "idle" | "running" | "done" = "idle";
    const now = () => (phase === "idle" ? rstate(null) : phase === "running" ? rstate(job("running", 0.5)) : rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 }));
    const { ctx, calls } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [200, now()],
      [`POST /makes/${MAKE}/motion/render`]: () => ((phase = "running"), [202, now()]),
    });
    motionRenderWait.maxMs = 0;
    expect(parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).job.status).toBe("running");
    phase = "done";
    const done = parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId })));
    expect(done.job.status).toBe("done");
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/motion/render"))).toHaveLength(1);
    expect(ctx.budget.maker?.renders).toBe(1);
  });

  it("a follow-up for a render that failed between calls reports that failure and starts none (review round 1, WARN 3)", async () => {
    const s = seed(AGENT);
    let phase: "idle" | "running" | "failed" = "idle";
    const now = () => (phase === "idle" ? rstate(null) : rstate(job(phase, phase === "running" ? 0.5 : 1, phase === "failed" ? "encoder crashed" : null)));
    const { ctx, calls } = makeCtx(s.doc, {
      "POST /makes": (c) => [201, { make: makeRow(c.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => [200, now()],
      [`POST /makes/${MAKE}/motion/render`]: () => ((phase = "running"), [202, now()]),
    });
    motionRenderWait.maxMs = 0;
    expect(parse(await H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).job.status).toBe("running");
    phase = "failed";
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/render failed: encoder crashed/);
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/motion/render"))).toHaveLength(1);
    expect(ctx.budget.maker?.renders).toBe(1);
  });

  it("refuses a user frame that is not selected, before any request", async () => {
    const s = seed();
    const { ctx, calls } = makeCtx(s.doc);
    await expect(H.render_motion(ctx, input("render_motion", { frameId: s.frameId }))).rejects.toThrow(/not made by this agent/);
    expect(calls).toHaveLength(0);
  });
});
