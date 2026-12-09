/** make_app_screens and link_screens against a stubbed loopback API and a real Y doc. */
import { addText, createCanvasDoc, createFrame, frameChildren, get, LOCAL, makeFrames, setFrameMake } from "@stash/doc";
import { APP_MAKER_TOOL_INPUTS, AGENT_TOOLS_PENDING } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { REF_CARD_GAP, REF_CARD_W } from "../src/maker/app";
import { toolsForScope } from "../src/mcp-main";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "e".repeat(32);
const base = (selected: string[] = []) => ({
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
});
interface Call {
  path: string;
  method: string;
  body: any;
}
type Route = (c: Call) => [number, unknown];

const make = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "app-screen", title: "Onboarding", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const refItem = { id: "ref-1", kind: "image", title: "Refero onboarding", cover: { media: { root: "library", path: "media/r.jpg" }, width: 1170, height: 2532 }, payload: { media: { root: "library", path: "media/r.jpg" } } };

function makeCtx(routes: Record<string, Route>, selected: string[] = []) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig(base(selected)),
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
  "GET /items/ref-1": () => [200, { item: refItem }],
  "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
  [`DELETE /makes/${MAKE}`]: () => [200, {}],
};
const input = (screens: unknown[], presetId = "app-iphone") => APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Onboarding", presetId, screens });

describe("app tools are live", () => {
  it("are offered in canvas scope", () => {
    expect(AGENT_TOOLS_PENDING).not.toContain("make_app_screens");
    expect(toolsForScope({ type: "canvas", canvasId: "main" })).toEqual(expect.arrayContaining(["make_app_screens", "link_screens"]));
  });
});

describe("make_app_screens", () => {
  it("makes one make of iPhone screens in a row with a status bar on each", async () => {
    const { ctx, calls } = makeCtx(okRoutes);
    const out = parse(await H.make_app_screens(ctx, input([{ name: "Welcome" }, { name: "Sign up" }, { name: "Done" }])));
    expect(out.makeId).toBe(MAKE);
    const frames = makeFrames(ctx.canvas!, MAKE);
    expect(frames.map((f) => f.id)).toEqual(out.frameIds);
    expect(frames.map((f) => [f.page, f.name, f.device, f.width, f.height, f.background])).toEqual([
      [0, "Welcome", "iphone", 393, 852, "#ffffff"],
      [1, "Sign up", "iphone", 393, 852, "#ffffff"],
      [2, "Done", "iphone", 393, 852, "#ffffff"],
    ]);
    // One row, no reference cards: step = width + 80; same top.
    expect(frames[1]!.left - frames[0]!.left).toBe(393 + 80);
    expect(new Set(frames.map((f) => f.top)).size).toBe(1);
    const kids = frameChildren(ctx.canvas!, frames[0]!.id) as any[];
    expect(kids.map((k) => k.name)).toEqual(["app.statusbar.time", "app.statusbar.signal-1", "app.statusbar.signal-2", "app.statusbar.signal-3", "app.statusbar.signal-4", "app.statusbar.battery", "app.statusbar.battery-level"]);
    expect(kids[0]).toMatchObject({ type: "text", text: "9:41" });
    // Every status bar node sits inside the iPhone's top safe area (59 px).
    for (const k of kids) expect(k.top + k.height / 2 - (frames[0]!.top - 426)).toBeLessThanOrEqual(59);
    expect(ctx.budget.maker?.nodes).toBe(3 * 8);
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ canvasId: "main", makeType: "app-screen", frameId: frames[0]!.id, title: "Onboarding" });
  });

  it("places a reference card left of its screen, clear of the arrow lane", async () => {
    const { ctx, calls } = makeCtx(okRoutes);
    const out = parse(await H.make_app_screens(ctx, input([{ name: "Welcome", referenceItemId: "ref-1" }, { name: "Next" }])));
    const [s1, s2] = makeFrames(ctx.canvas!, MAKE);
    const card = get<any>(ctx.canvas!, "artboards", out.screens[0].referenceNodeId);
    expect(card).toMatchObject({ itemId: "ref-1", width: REF_CARD_W, createdBy: "agent:chat" });
    expect(card.left + card.width / 2).toBe(s1!.left - s1!.width / 2 - REF_CARD_GAP);
    expect(card.top - card.height / 2).toBe(s1!.top - s1!.height / 2);
    expect(out.screens[1].referenceNodeId).toBeNull();
    // Every screen keeps the card column, so the arrow lane (32 px) left of screen 2 is clear of screen 1.
    expect(s2!.left - s1!.left).toBe(393 + REF_CARD_W + REF_CARD_GAP + 80);
    expect(calls.find((c) => c.method === "GET")!.path).toBe("/items/ref-1?use=make");
    expect(ctx.budget.maker?.nodes).toBe(2 * 8 + 1);
  });

  it("gives a desktop screen no status bar", async () => {
    const { ctx } = makeCtx(okRoutes);
    const out = parse(await H.make_app_screens(ctx, input([{ name: "Dashboard" }], "app-desktop")));
    expect(out.device).toBe("desktop");
    expect(frameChildren(ctx.canvas!, out.frameIds[0])).toHaveLength(0);
    expect(ctx.budget.maker?.nodes).toBe(1);
  });

  it("refuses a non-app preset and leaves nothing when a reference is refused", async () => {
    const { ctx } = makeCtx(okRoutes);
    await expect(H.make_app_screens(ctx, { title: "x", presetId: "sb-wide", screens: [{ name: "a" }] } as never)).rejects.toThrow(/app-iphone/);
    const { ctx: c2, calls } = makeCtx({ ...okRoutes, "GET /items/ref-1": () => [403, { error: "item not allowed in this run" }] });
    await expect(H.make_app_screens(c2, input([{ name: "a", referenceItemId: "ref-1" }]))).rejects.toThrow(/not allowed/);
    expect(c2.canvas!.getMap("artboards").size).toBe(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("removes the screens and the make when the make cannot be created", async () => {
    const { ctx } = makeCtx({ ...okRoutes, "POST /makes": () => [500, { error: "store failed" }] });
    await expect(H.make_app_screens(ctx, input([{ name: "a" }, { name: "b" }]))).rejects.toThrow(/store failed/);
    expect(ctx.canvas!.getMap("artboards").size).toBe(0);
  });
});

describe("link_screens", () => {
  async function threeScreens() {
    const { ctx } = makeCtx(okRoutes);
    const out = parse(await H.make_app_screens(ctx, input([{ name: "Welcome" }, { name: "Sign up" }, { name: "Done" }])));
    const doc = ctx.canvas!;
    const btn = addText(doc, { frameId: out.frameIds[0], x: 40, y: 700, width: 313, height: 56, text: "Get started" }, "agent:chat");
    return { ctx, doc, out, btn };
  }

  it("links an own node to a screen of the same make", async () => {
    const { ctx, doc, out, btn } = await threeScreens();
    const res = parse(await H.link_screens(ctx, { links: [{ nodeId: btn, toFrameId: out.frameIds[1] }] }));
    expect(res.linked).toEqual([{ nodeId: btn, toFrameId: out.frameIds[1] }]);
    expect(get<any>(doc, "artboards", btn).linkTo).toBe(out.frameIds[1]);
  });

  it("checks every link before writing any", async () => {
    const { ctx, doc, out, btn } = await threeScreens();
    const other = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 9000, y: 0 }, LOCAL);
    setFrameMake(doc, other, "m_" + "f".repeat(32), LOCAL);
    await expect(
      H.link_screens(ctx, { links: [{ nodeId: btn, toFrameId: out.frameIds[1] }, { nodeId: btn + "x", toFrameId: out.frameIds[2] }] }),
    ).rejects.toThrow(/not found/);
    expect(get<any>(doc, "artboards", btn).linkTo).toBeUndefined();
    await expect(H.link_screens(ctx, { links: [{ nodeId: btn, toFrameId: other }] })).rejects.toThrow(/same app/);
    await expect(H.link_screens(ctx, { links: [{ nodeId: btn, toFrameId: out.frameIds[0] }] })).rejects.toThrow(/own screen/);
    await expect(H.link_screens(ctx, { links: [{ nodeId: btn, toFrameId: out.frameIds[1] }, { nodeId: btn, toFrameId: out.frameIds[2] }] })).rejects.toThrow(/twice/);
  });

  it("refuses a person's node unless it is selected", async () => {
    const { ctx, doc, out } = await threeScreens();
    const theirs = addText(doc, { frameId: out.frameIds[0], x: 40, y: 600, width: 100, height: 40, text: "Skip" }, LOCAL);
    await expect(H.link_screens(ctx, { links: [{ nodeId: theirs, toFrameId: out.frameIds[2] }] })).rejects.toThrow(/not made by this agent/);
    ctx.config = readConfig(base([theirs]));
    await H.link_screens(ctx, { links: [{ nodeId: theirs, toFrameId: out.frameIds[2] }] });
    expect(get<any>(doc, "artboards", theirs).linkTo).toBe(out.frameIds[2]);
  });
});
