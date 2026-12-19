import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake, setLocked } from "@stash/doc";
import { AgentToolNameSchema, ChatEventSchema, MOTION_MAKER_TOOL_INPUTS, TOOL_RESULT_ITEMS_MAX, ToolResultItemSchema } from "@stash/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeStateAsUpdate, type Doc } from "yjs";
import { z } from "zod";
import { motionRenderWait } from "../src/maker/motion";
import { TOOL_HANDLERS as H } from "../src/tools";
import { makeTestCtx, parseUntrusted as parse, type RouteFn } from "./helpers";

const MAKE = "m_" + "a".repeat(32), JOB = "r_" + "b".repeat(32), AGENT = "agent:chat" as const;
const mInput = <K extends keyof typeof MOTION_MAKER_TOOL_INPUTS>(k: K, v: unknown) => MOTION_MAKER_TOOL_INPUTS[k].parse(v) as never;
const job = (status: string, progress = 0, error: string | null = null) => ({ id: JOB, makeId: MAKE, status, progress, error, createdAt: "t", updatedAt: "t" });
const rstate = (j: unknown, output: unknown = null) => ({ job: j, outputJobId: output ? JOB : null, output, fingerprint: "abcd1234" });
const makeRow = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "motion", title: "Promo", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });

function seed(by: "local-user" | typeof AGENT = "local-user") {
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, by);
  const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, by);
  const b = addText(doc, { frameId, text: "Subline", width: 400, height: 40, y: 120 }, by);
  return { doc, frameId, a, b, anim: (id: string) => frameChildren(doc, frameId).find((n) => n.id === id)?.anim ?? null };
}
function ctxWith(doc: Doc, routes: Record<string, RouteFn> = {}, selected: string[] = []) {
  let flushes = 0;
  return { ...makeTestCtx({ canvas: doc, routes, selected, flush: async () => void flushes++ }), flushes: () => flushes };
}

beforeEach(() => { motionRenderWait.pollMs = 5; motionRenderWait.maxMs = 2_000; });

describe("animate_nodes", () => {
  it("sets durationS, checks frame/layer permissions, applies presets with stagger and explicit steps", async () => {
    const s = seed(), c = ctxWith(s.doc, {}, [s.frameId]), beforeKids = frameChildren(s.doc, s.frameId);
    expect(parse(await H.animate_nodes(c.ctx, mInput("animate_nodes", { frameId: s.frameId, durationS: 10 }))).durationS).toBe(10);
    expect(parse(await H.get_canvas(c.ctx, {})).frames[0].durationS).toBe(10);
    expect(frameChildren(s.doc, s.frameId)).toEqual(beforeKids);
    expect(c.flushes()).toBe(1);
    for (const durationS of [0.4, 16]) expect(() => mInput("animate_nodes", { frameId: s.frameId, durationS })).toThrow(/0\.5.*15/);

    const s2 = seed(), edit = { frameId: s2.frameId, durationS: 10, preset: "fade-up", nodeIds: [s2.a] };
    await expect(H.animate_nodes(ctxWith(s2.doc, {}, [s2.a]).ctx, mInput("animate_nodes", edit))).rejects.toThrow(/not selected/);
    expect(s2.anim(s2.a)).toBeNull();
    setLocked(s2.doc, [s2.b], true, "local-user");
    const fCtx = ctxWith(s2.doc, {}, [s2.frameId]).ctx;
    await expect(H.animate_nodes(fCtx, mInput("animate_nodes", { ...edit, nodeIds: [s2.a, s2.b] }))).rejects.toThrow(/locked/);
    expect(s2.anim(s2.a)).toBeNull();
    await expect(H.animate_nodes(fCtx, mInput("animate_nodes", { frameId: s2.frameId, preset: "fade-up", nodeIds: [s2.b] }))).rejects.toThrow(/locked/);
    expect(parse(await H.animate_nodes(fCtx, mInput("animate_nodes", edit))).durationS).toBe(10);
    expect(s2.anim(s2.a)).not.toBeNull();

    const s3 = seed(AGENT), c3 = ctxWith(s3.doc);
    let tx = 0; s3.doc.on("afterTransaction", (t) => t.origin === AGENT && tx++);
    const out3 = parse(await H.animate_nodes(c3.ctx, mInput("animate_nodes", { frameId: s3.frameId, preset: "fade-up", nodeIds: [s3.a, s3.b], stagger: 0.1 })));
    expect(tx).toBe(1); expect(c3.flushes()).toBe(1);
    expect(Math.min(...s3.anim(s3.b)!.map((x) => x.t))).toBeCloseTo(Math.min(...s3.anim(s3.a)!.map((x) => x.t)) + 0.1);
    expect(out3.warning).toBeUndefined();

    const s4 = seed(AGENT), ids = [s4.a, s4.b];
    for (let i = 0; i < 8; i++) ids.push(addText(s4.doc, { frameId: s4.frameId, text: `Row ${i}`, width: 200, height: 30, y: 160 + i * 20 }, AGENT));
    const snap = Buffer.from(encodeStateAsUpdate(s4.doc));
    await expect(H.animate_nodes(ctxWith(s4.doc).ctx, mInput("animate_nodes", { frameId: s4.frameId, preset: "fade-up", nodeIds: ids, stagger: 2 }))).rejects.toThrow(/stagger|15/);
    expect(Buffer.from(encodeStateAsUpdate(s4.doc)).equals(snap)).toBe(true);

    const s5 = seed(), steps = [{ prop: "opacity", from: 0, to: 1, t: 4.5, dur: 1, ease: "linear" }];
    const out5 = parse(await H.animate_nodes(ctxWith(s5.doc, {}, [s5.a]).ctx, mInput("animate_nodes", { frameId: s5.frameId, set: [{ nodeId: s5.a, steps }] })));
    expect(s5.anim(s5.a)).toEqual(steps);
    expect(out5.nodes[0].endsAtS).toBe(5.5);
    expect(out5.warning).toMatch(/after the frame ends/);
    await expect(H.animate_nodes(ctxWith(s5.doc, {}, [s5.a]).ctx, mInput("animate_nodes", { frameId: s5.frameId, preset: "fade-up", nodeIds: [s5.a, s5.b] }))).rejects.toThrow(/not made by this agent/);

    const other = createFrame(s3.doc, { makeType: "ad", width: 400, height: 400, x: 900, y: 0 }, AGENT);
    const stray = addText(s3.doc, { frameId: other, text: "x", width: 50, height: 20 }, AGENT);
    await expect(H.animate_nodes(c3.ctx, mInput("animate_nodes", { frameId: s3.frameId, preset: "fade-up", nodeIds: [stray] }))).rejects.toThrow(/not a layer/);
    await expect(H.animate_nodes(c3.ctx, mInput("animate_nodes", { frameId: s3.frameId, preset: "fade-up", nodeIds: [s3.a, s3.a] }))).rejects.toThrow(/twice/);
    await expect(H.animate_nodes(c3.ctx, mInput("animate_nodes", { frameId: other, preset: "fade-up", nodeIds: [stray] }))).rejects.toThrow(/not a motion frame/);
  });
});

describe("render_motion", () => {
  it("creates make, polls to done, relinks stale make, refunds 501, joins running and enforces auth", async () => {
    const s = seed(AGENT); let polls = 0;
    const c = ctxWith(s.doc, {
      "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }],
      [`GET /makes/${MAKE}/motion/render`]: () => (polls++ === 0 ? [200, rstate(null)] : polls < 3 ? [200, rstate(job("running", 0.5))] : [200, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1234 })]),
      [`POST /makes/${MAKE}/motion/render`]: () => [202, rstate(job("queued"))],
    });
    const out = parse(await H.render_motion(c.ctx, mInput("render_motion", { frameId: s.frameId })));
    expect(out).toMatchObject({ job: { status: "done" }, output: { url: "/m.mp4", width: 640, height: 360, bytes: 1234 } });
    expect(c.ctx.budget.maker?.renders).toBe(1);
    expect(getFrame(s.doc, s.frameId)?.makeId).toBe(MAKE);

    const s2 = seed(AGENT), STALE = "m_" + "d".repeat(32); setFrameMake(s2.doc, s2.frameId, STALE, AGENT);
    const c2 = ctxWith(s2.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => [200, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })], [`POST /makes/${MAKE}/motion/render`]: () => [202, rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })] });
    expect(parse(await H.render_motion(c2.ctx, mInput("render_motion", { frameId: s2.frameId }))).makeId).toBe(MAKE);
    expect(c2.calls.some((x) => x.path.includes(`/makes/${STALE}/motion`))).toBe(false);

    const s501 = seed(AGENT), c501 = ctxWith(s501.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => [501, { error: "not built" }] });
    await expect(H.render_motion(c501.ctx, mInput("render_motion", { frameId: s501.frameId }))).rejects.toThrow(/not available in this build yet/);
    expect(c501.ctx.budget.maker?.renders ?? 0).toBe(0);

    const sJoin = seed(AGENT); let jp = 0;
    const cJoin = ctxWith(sJoin.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => (jp++ < 2 ? [200, rstate(job("running", 0.3))] : [200, rstate(job("failed", 0.3, "edited during render"))]) });
    await expect(H.render_motion(cJoin.ctx, mInput("render_motion", { frameId: sJoin.frameId }))).rejects.toThrow(/edited during render/);
    expect(cJoin.ctx.budget.maker?.renders ?? 0).toBe(0);

    const sAuth = seed(), cAuth = ctxWith(sAuth.doc);
    await expect(H.render_motion(cAuth.ctx, mInput("render_motion", { frameId: sAuth.frameId }))).rejects.toThrow(/not made by this agent/);
    expect(cAuth.calls).toHaveLength(0);
  });

  it("rejects superseded renders, mismatched outputJobId, timeout leaks, and handles follow-ups at/under cap", async () => {
    for (const [label, second, re] of [
      ["superseded", rstate({ ...job("done"), id: "r_" + "c".repeat(32) }, { url: "/rep.mp4" }), /superseded/],
      ["output mismatch", { ...rstate(job("done"), { url: "/prev.mp4" }), outputJobId: "r_" + "c".repeat(32) }, /unavailable/],
    ] as const) {
      const s = seed(AGENT); let p = 0;
      const c = ctxWith(s.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => [200, p++ === 0 ? rstate(job("running")) : second] });
      await expect(H.render_motion(c.ctx, mInput("render_motion", { frameId: s.frameId })), label).rejects.toThrow(re);
    }

    for (const which of ["same", "replacement"] as const) {
      const s = seed(AGENT); let p = 0;
      const c = ctxWith(s.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => {
        if (p++ === 0) return [200, rstate(job("running"))];
        vi.setSystemTime(Date.now() + motionRenderWait.maxMs);
        return [200, { ...rstate({ ...job("running"), id: which === "same" ? JOB : "r_" + "c".repeat(32) }, { url: "/prev.mp4" }), outputJobId: "r_" + "d".repeat(32) }];
      } });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const res = H.render_motion(c.ctx, mInput("render_motion", { frameId: s.frameId }));
        if (which === "replacement") await expect(res).rejects.toThrow(/superseded/);
        else expect(parse(await res)).toMatchObject({ job: { id: JOB, status: "running" }, output: null });
      } finally { vi.useRealTimers(); }
    }

    const sCap = seed(AGENT); setFrameMake(sCap.doc, sCap.frameId, MAKE, AGENT);
    let running = true;
    const cCap = ctxWith(sCap.doc, { [`GET /makes/${MAKE}/motion/render`]: () => [200, running ? rstate(job("running", 0.5)) : rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 })] });
    cCap.ctx.budget.maker = { renders: 2 };
    motionRenderWait.maxMs = 0;
    expect(parse(await H.render_motion(cCap.ctx, mInput("render_motion", { frameId: sCap.frameId }))).job.status).toBe("running");
    running = false;
    expect(parse(await H.render_motion(cCap.ctx, mInput("render_motion", { frameId: sCap.frameId }))).job.status).toBe("done");
    await expect(H.render_motion(cCap.ctx, mInput("render_motion", { frameId: sCap.frameId }))).rejects.toThrow(/renders limit/);

    for (const endState of ["done", "failed"] as const) {
      const sF = seed(AGENT); let phase: "idle" | "running" | "done" | "failed" = "idle";
      const now = () => (phase === "idle" ? rstate(null) : phase === "done" ? rstate(job("done", 1), { url: "/m.mp4", width: 640, height: 360, bytes: 1 }) : rstate(job(phase, 0.5, phase === "failed" ? "encoder crashed" : null)));
      const cF = ctxWith(sF.doc, { "POST /makes": (x) => [201, { make: makeRow(x.body.frameId) }], [`GET /makes/${MAKE}/motion/render`]: () => [200, now()], [`POST /makes/${MAKE}/motion/render`]: () => ((phase = "running"), [202, now()]) });
      expect(parse(await H.render_motion(cF.ctx, mInput("render_motion", { frameId: sF.frameId }))).job.status).toBe("running");
      phase = endState;
      const follow = H.render_motion(cF.ctx, mInput("render_motion", { frameId: sF.frameId }));
      if (endState === "done") expect(parse(await follow).job.status).toBe("done");
      else await expect(follow).rejects.toThrow(/render failed: encoder crashed/);
      expect(cF.calls.filter((x) => x.method === "POST" && x.path.endsWith("/motion/render"))).toHaveLength(1);
    }

    const oldResult = z.object({ type: z.literal("tool_result"), callId: z.string(), name: AgentToolNameSchema, ok: z.boolean(), summary: z.string(), error: z.string().nullable(), items: z.array(ToolResultItemSchema).max(TOOL_RESULT_ITEMS_MAX).optional() });
    const line = { type: "tool_result", callId: "film", name: "render_motion", ok: true, summary: "MP4 ready", error: null };
    const stored = ChatEventSchema.parse({ ...line, motionRender: { makeId: MAKE, jobId: JOB } });
    expect(stored).toHaveProperty("motionRender", { makeId: MAKE, jobId: JOB });
    expect(oldResult.parse(stored)).toEqual(line);
  });
});
