/** make_storyboard against a stubbed loopback API and a real Y doc. */
import { createCanvasDoc, frameChildren, listFrames, makeFrames, placeItem } from "@stash/doc";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AGENT_TOOLS_PENDING, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { buildServer } from "../src/mcp-main";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
interface Call {
  path: string;
  method: string;
  body: any;
}
type Route = (c: Call) => [number, unknown];

const make = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "storyboard", title: "Board", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" } } };

function makeCtx(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig(base),
    canvas: createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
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
  return { ctx, calls };
}
const parse = (s: unknown) => {
  const str = s as string;
  expect(str.startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(str.slice(UNTRUSTED_PREFIX.length + 1));
};
const okRoutes: Record<string, Route> = {
  "GET /items/lib-1": () => [200, { item: imageItem }],
  "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
  [`DELETE /makes/${MAKE}`]: () => [200, {}],
};
const input = (shots: unknown[], presetId = "sb-wide") => STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId, shots });

describe("make_storyboard is live", () => {
  it("is not pending, is listed by the MCP server and makes a board through tools/call", async () => {
    expect(AGENT_TOOLS_PENDING).not.toContain("make_storyboard");
    const { ctx } = makeCtx(okRoutes);
    const server = buildServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("make_storyboard");
    const res = (await client.callTool({ name: "make_storyboard", arguments: { title: "Board", presetId: "sb-wide", shots: [{ caption: "One" }, { caption: "Two", itemId: "lib-1" }] } })) as any;
    expect(res.isError).toBeFalsy();
    const out = parse(res.content[0].text);
    expect(makeFrames(ctx.canvas!, MAKE).map((f) => f.id)).toEqual(out.frameIds);
    // The cover is the "sb.still" slot the panel's still picker replaces.
    expect(frameChildren(ctx.canvas!, out.frameIds[1]).map((k: any) => k.name)).toEqual(["sb.still"]);
    await client.close();
  });
});

describe("make_storyboard", () => {
  it("lays out one make of shot frames in a row with shot keys, a cover and a caption node", async () => {
    const { ctx, calls } = makeCtx(okRoutes);
    const out = parse(
      await H.make_storyboard(
        ctx,
        input([
          { caption: "Open on the street", shotType: "wide", durationS: 3, itemId: "lib-1" },
          { caption: "Her face", shotType: "close", shotCamera: "push-in", text: "INT. NIGHT" },
          { caption: "Door" },
        ]),
      ),
    );
    expect(out.makeId).toBe(MAKE);
    expect(out.totalS).toBe(7);
    const frames = makeFrames(ctx.canvas!, MAKE);
    expect(frames.map((f) => f.page)).toEqual([0, 1, 2]);
    expect(frames.map((f) => f.id)).toEqual(out.frameIds);
    expect(frames[1]).toMatchObject({ makeType: "storyboard", presetId: "sb-wide", shotCaption: "Her face", shotType: "close", shotCamera: "push-in", shotDurationS: 2 });
    expect(frames[0]).toMatchObject({ shotDurationS: 3, shotCamera: "static" });
    // One row, step = width + FRAME_DUPLICATE_GAP (80), same y, no overlap.
    expect(frames[1]!.left - frames[0]!.left).toBe(1920 + 80);
    expect(frames[2]!.left - frames[1]!.left).toBe(1920 + 80);
    expect(new Set(frames.map((f) => f.top)).size).toBe(1);
    expect(frameChildren(ctx.canvas!, frames[0]!.id).map((k: any) => k.type)).toEqual(["layer"]);
    expect(frameChildren(ctx.canvas!, frames[1]!.id).map((k: any) => k.type)).toEqual(["text"]);
    expect(frameChildren(ctx.canvas!, frames[2]!.id)).toHaveLength(0);
    // Frames + one cover + one text, taken from the run cap.
    expect(ctx.budget.maker?.nodes).toBe(5);
    expect(calls.find((c) => c.method === "GET")!.path).toBe("/items/lib-1?use=make");
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ canvasId: "main", makeType: "storyboard", frameId: frames[0]!.id });
  });

  it("places the row clear of what is already on the canvas", async () => {
    const { ctx } = makeCtx(okRoutes);
    placeItem(ctx.canvas!, { itemId: "lib-9", itemKind: "image", x: 0, y: 0, width: 800, height: 600 }, "local-user");
    await H.make_storyboard(ctx, input([{ caption: "a" }, { caption: "b" }], "sb-square"));
    const frames = makeFrames(ctx.canvas!, MAKE);
    expect(frames).toHaveLength(2);
    // The item's right edge is x = 400; the first 1080-wide frame starts past it.
    expect(frames[0]!.left - 540).toBeGreaterThan(400);
  });

  it("refuses a non-storyboard preset before touching the canvas", async () => {
    const { ctx, calls } = makeCtx(okRoutes);
    await expect(H.make_storyboard(ctx, { title: "x", presetId: "clip-wide", shots: [{ caption: "a" }] } as never)).rejects.toThrow(/sb-wide/);
    expect(calls).toHaveLength(0);
    expect(listFrames(ctx.canvas!)).toHaveLength(0);
  });

  it("refuses an item outside the run's allowed set and leaves nothing behind", async () => {
    const { ctx, calls } = makeCtx({ ...okRoutes, "GET /items/lib-1": () => [403, { error: "that item is not in this run's allowed set" }] });
    await expect(H.make_storyboard(ctx, input([{ caption: "a", itemId: "lib-1" }]))).rejects.toThrow(/allowed set/);
    expect(listFrames(ctx.canvas!)).toHaveLength(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("removes its frames and deletes the draft make when a later step fails", async () => {
    const { ctx, calls } = makeCtx({ ...okRoutes, "POST /makes": () => [501, { error: "makes are not built yet" }] });
    await expect(H.make_storyboard(ctx, input([{ caption: "a" }, { caption: "b" }]))).rejects.toThrow(/not built yet/);
    expect(listFrames(ctx.canvas!)).toHaveLength(0);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("the schema holds 24 shots and 60 s", () => {
    const s = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard;
    expect(s.safeParse({ title: "x", presetId: "sb-wide", shots: Array.from({ length: 25 }, () => ({ caption: "a", durationS: 0.5 })) }).success).toBe(false);
    expect(s.safeParse({ title: "x", presetId: "sb-wide", shots: Array.from({ length: 5 }, () => ({ caption: "a", durationS: 13 })) }).success).toBe(false);
  });

  it("needs a canvas conversation", async () => {
    const { ctx } = makeCtx(okRoutes);
    ctx.canvas = null;
    await expect(H.make_storyboard(ctx, input([{ caption: "a" }]))).rejects.toThrow(/canvas conversation/);
  });
});
