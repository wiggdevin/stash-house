/** view_frame (N6): the MCP handler picks frames, posts to /agent/view and returns image blocks; canvas scope only. */
import { AGENT_TOOL_INPUTS } from "@stash/schema";
import { createCanvasDoc, createFrame } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { googleToolAllowed, readConfig } from "../src/config";
import { toolsForScope } from "../src/mcp-main";
import { frameNote, framesInView, ImageResult, MAX_VIEW_CALLS, SKIP_REASON_MAX, TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

function makeCtx(doc: Doc | null, context: Record<string, unknown> = {}) {
  const calls: { path: string; body: any }[] = [];
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5340/api",
      STASH_SYNC: "ws://127.0.0.1:5341",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify(doc ? { type: "canvas", canvasId: "main" } : { type: "library" }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: doc ? "canvas" : "library", selectedNodeIds: [], itemIds: [], ...context }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0, views: 0 },
    async api(path, init) {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ path, body });
      const frames: string[] = body?.frames ?? [];
      const out = {
        images: frames.slice(0, 1).map((frameId) => ({ frameId, name: "Ad", frameTimesMs: body.timesMs, width: 768, height: 1024, mimeType: "image/jpeg", data: JPEG })),
        skipped: frames.slice(1).map((frameId) => ({ frameId, reason: "a site frame; read it with read_site" })),
      };
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls };
}

function canvas() {
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 0, y: 0, name: "Ad" }, "local-user");
  const b = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 5000, y: 0, name: "Far" }, "local-user");
  return { doc, a, b };
}

describe("view_frame (MCP handler)", () => {
  it("passes a skip reason of SKIP_REASON_MAX characters to the model whole and cuts a longer one (Sol verify W1/W5)", async () => {
    const { doc, a, b } = canvas();
    const whole = "x".repeat(SKIP_REASON_MAX - 1) + "!";
    const { ctx } = makeCtx(doc);
    ctx.api = async () =>
      new Response(JSON.stringify({ images: [], skipped: [{ frameId: a, reason: whole }, { frameId: b, reason: whole + "y" }] }), { status: 200 });
    const r = (await H.view_frame(ctx, { frameIds: [a, b] })) as ImageResult;
    const skipped = (r.meta as { skipped: { reason: string }[] }).skipped;
    expect(skipped[0]!.reason).toBe(whole);
    expect(skipped[1]!.reason).toBe(whole + "…");
  });

  it("renders the selected frame and returns one image block with untrusted meta", async () => {
    const { doc, a } = canvas();
    const { ctx, calls } = makeCtx(doc, { selectedNodeIds: [a] });
    const out = await H.view_frame(ctx, {});
    expect(out).toBeInstanceOf(ImageResult);
    const r = out as ImageResult;
    expect(r.images).toEqual([{ data: JPEG, mimeType: "image/jpeg" }]);
    expect(r.meta).toMatchObject({ shown: [{ frameId: a, width: 768, height: 1024 }], skipped: [] });
    expect(calls).toEqual([{ path: "/agent/view", body: { frames: [a] } }]);
  });

  it("never presents an unpositioned image as a successful site check", async () => {
    const { doc, a } = canvas();
    const { ctx } = makeCtx(doc);
    const result = await H.view_frame(ctx, { frameIds:[a], site:{act:0,progress:0.4} }) as ImageResult;
    expect(result.images).toEqual([]);
    expect(result.meta).toMatchObject({ viewsLeft: 7, skipped:[{frameId:a, reason:expect.stringContaining("position")}] });
  });

  it("sends one motion frame and the requested milliseconds, and describes the sheet", async () => {
    const { doc, a, b } = canvas();
    const { ctx, calls } = makeCtx(doc);
    const timesMs = [0, 500, 1000];
    const input = AGENT_TOOL_INPUTS.view_frame;
    const out = await H.view_frame(ctx, input.parse({ frameIds: [a], timesMs })) as ImageResult;
    expect(calls).toEqual([{ path: "/agent/view", body: { frames: [a], timesMs } }]);
    expect(out.meta).toMatchObject({ shown: [{ frameId: a, frameTimesMs: timesMs }], note: expect.stringContaining("frameTimesMs") });
    expect(input.safeParse({ frameIds: [a, b], timesMs }).success).toBe(false);
    expect(input.safeParse({ frameIds: [a], timesMs: Array.from({ length: 9 }, (_, i) => i) }).success).toBe(true);
    expect(input.safeParse({ frameIds: [a], timesMs: Array(10).fill(0) }).success).toBe(false);
  });

  it("takes named frames, reports skipped ones, and counts against the shared view cap", async () => {
    const { doc, a, b } = canvas();
    const { ctx } = makeCtx(doc);
    const r = (await H.view_frame(ctx, { frameIds: [a, b] })) as ImageResult;
    expect(r.meta).toMatchObject({ shown: [{ frameId: a }], skipped: [{ frameId: b, reason: expect.stringContaining("read_site") }] });
    expect(ctx.budget.views).toBe(1);
    ctx.budget.views = MAX_VIEW_CALLS;
    await expect(H.view_frame(ctx, { frameIds: [a] })).rejects.toThrow(/at most/);
  });

  it("without a selection and without a band, has nothing to look at and says it saw nothing", async () => {
    const { doc } = canvas();
    const { ctx, calls } = makeCtx(doc);
    await expect(H.view_frame(ctx, {})).rejects.toThrow(/seen nothing.*frameIds/);
    expect(calls).toEqual([]);
  });

  it("says plainly when no image came back, and names unseen frames when some did", async () => {
    const { doc, a, b } = canvas();
    const { ctx } = makeCtx(doc);
    ctx.api = async () => new Response(JSON.stringify({ images: [], skipped: [{ frameId: a, reason: "the frame could not be rendered" }] }), { status: 200 });
    const none = (await H.view_frame(ctx, { frameIds: [a] })) as ImageResult;
    expect(none.images).toEqual([]);
    expect((none.meta as { note: string }).note).toMatch(/NOT seen any frame.*could not see it.*layout only/);
    const some = (await H.view_frame(makeCtx(doc).ctx, { frameIds: [a, b] })) as ImageResult;
    expect((some.meta as { note: string }).note).toMatch(/still render.*did NOT see the frames in `skipped`/);
    expect(frameNote(1, 0, 2)).toMatch(/2 more frame\(s\) are in view/);
  });
  it("is a canvas tool: absent in library scope and in google mode, refused without a canvas", async () => {
    expect(toolsForScope({ type: "canvas", canvasId: "main" })).toContain("view_frame");
    expect(toolsForScope({ type: "library" })).not.toContain("view_frame");
    expect(googleToolAllowed("view_frame")).toBe(false);
    const { ctx } = makeCtx(null);
    await expect(H.view_frame(ctx, { frameIds: ["f"] })).rejects.toThrow();
  });
});

describe("framesInView (frame left/top are centres; visible is a top-left rectangle)", () => {
  const ctx = (visible: { x: number; y: number; width: number; height: number }, selectedNodeIds: string[] = []) => ({ surface: "canvas" as const, selectedNodeIds, itemIds: [], visible });

  it("picks a frame the band sits inside and not one the band only passes on the wrong side (review B1)", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", width: 1000, height: 1000, x: 0, y: 0, name: "Centre" }, "local-user");
    // The frame spans -500..500 on both axes.
    expect(framesInView(doc, ctx({ x: -400, y: -400, width: 100, height: 100 })).ids).toEqual([f]);
    expect(framesInView(doc, ctx({ x: 600, y: 600, width: 100, height: 100 })).ids).toEqual([]);
    // Partial edge overlaps from each side, and a band that just misses each edge.
    expect(framesInView(doc, ctx({ x: 450, y: 0, width: 300, height: 100 })).ids).toEqual([f]);
    expect(framesInView(doc, ctx({ x: -750, y: 0, width: 300, height: 100 })).ids).toEqual([f]);
    expect(framesInView(doc, ctx({ x: 0, y: -560, width: 100, height: 100 })).ids).toEqual([f]);
    expect(framesInView(doc, ctx({ x: 500, y: 0, width: 300, height: 100 })).ids).toEqual([]);
    expect(framesInView(doc, ctx({ x: -800, y: 0, width: 300, height: 100 })).ids).toEqual([]);
  });

  it("follows a pan across a row of three frames at zoom 0.25 (world band from a 1600x1000 screen)", () => {
    const doc = createCanvasDoc();
    // Three 1080x1350 frames centred 2000 apart: x spans -540..540, 1460..2540, 3460..4540.
    const ids = [0, 2000, 4000].map((x, i) => createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x, y: 0, name: `F${i}` }, "local-user"));
    // visibleBand with no dock: world = (screen + 24 margin - viewport) / zoom; a 1600x1000 screen at zoom 0.25 is a
    // 6208x3808 world band. `left` is the band's world left edge; the screen is panned to put it there.
    const band = (left: number) => {
      const vx = 24 - 0.25 * left;
      const vy = 24 + 0.25 * 1500;
      return { x: (24 - vx) / 0.25, y: (24 - vy) / 0.25, width: (1600 - 48) / 0.25, height: (1000 - 48) / 0.25 };
    };
    expect(band(-700)).toEqual({ x: -700, y: -1500, width: 6208, height: 3808 });
    // -700..5508: all three whole.
    expect(framesInView(doc, ctx(band(-700))).ids).toEqual(ids);
    // Panned right, 3300..9508: only F2.
    expect(framesInView(doc, ctx(band(3300))).ids).toEqual([ids[2]]);
    // 520..6728: F1 and F2 whole first, then F0's 20 px sliver.
    expect(framesInView(doc, ctx(band(520))).ids).toEqual([ids[1], ids[2], ids[0]]);
  });

  it("skips hidden frames, prefers the selection, and keeps the 3 most visible with a count of the rest", () => {
    const doc = createCanvasDoc();
    const ids = [0, 1, 2, 3, 4].map((i) => createFrame(doc, { makeType: "ad", width: 100, height: 100, x: i * 200, y: 0, name: `F${i}` }, "local-user"));
    (doc.getMap("artboards").get(ids[0]!) as import("yjs").Map<unknown>).set("visible", false);
    // Band x 0..1000 at y -50..50: F0 hidden, F1-F4 whole, so three of four and one more.
    const all = framesInView(doc, ctx({ x: 0, y: -50, width: 1000, height: 100 }));
    expect(all.ids).toHaveLength(3);
    expect(all.ids).not.toContain(ids[0]);
    expect(all.more).toBe(1);
    // A band covering F4 fully and half of F3 (x 600..1000): F4 first.
    expect(framesInView(doc, ctx({ x: 600, y: -50, width: 400, height: 100 })).ids).toEqual([ids[4], ids[3]]);
    // A selected frame wins over the band, even off screen.
    expect(framesInView(doc, ctx({ x: 650, y: -50, width: 400, height: 100 }, [ids[1]!])).ids).toEqual([ids[1]]);
  });
});
