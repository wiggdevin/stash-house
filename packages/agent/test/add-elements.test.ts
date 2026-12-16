/**
 * add_elements (batch draw, 2026-12-15): many shapes and texts into one frame in one call. One transaction (one update,
 * one undo step), all or nothing (an invalid element writes nothing and is named by index), 1 to 50 elements, the node
 * budget taken up front and refunded on failure, the frame edit rule, the canvas size cap, and the tool lists.
 */
import { addShape as docAddShape, createCanvasDoc, createFrame as docCreateFrame, frameChildren, setLocked } from "@stash/doc";
import { ADD_ELEMENTS_MAX, ADD_ELEMENTS_TEXT_MAX, AGENT_ACTIVE_TOOL_NAMES, AGENT_TOOL_INPUTS, CANVAS_WRITE_TOOLS, MAKER_RUN_CAPS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { toolsForScope } from "../src/mcp-main";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const ORIGIN = "agent:chat";

const items: Record<string, unknown> = {
  "font-1": { id: "font-1", kind: "font-family", title: "Söhne", cover: null, assets: [], payload: { family: "Söhne", files: [{ label: "Regular", media: { root: "library", path: "f/s.woff2" }, style: "normal", format: "woff2", variable: false }] } },
  "img-1": { id: "img-1", kind: "image", title: "Not a font", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 20, height: 10 } },
};

function makeCtx(opts: { selected?: string[]; canvas?: Y.Doc } = {}) {
  const calls: string[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }) }),
    canvas: opts.canvas ?? createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    async api(path) {
      calls.push(path);
      const id = decodeURIComponent(path.replace(/^\/items\//, "").replace(/\?use=make$/, ""));
      const item = items[id];
      return new Response(JSON.stringify(item ? { item } : { error: "not found" }), { status: item ? 200 : 404 });
    },
  };
  return { ctx, calls, doc: ctx.canvas as Y.Doc };
}

/** Counts the doc's update events while `run` works. */
async function updatesDuring(doc: Y.Doc, run: () => Promise<unknown>): Promise<{ updates: number; out: unknown; error: unknown }> {
  let updates = 0;
  const on = () => void updates++;
  doc.on("update", on);
  try {
    const out = await run();
    return { updates, out, error: null };
  } catch (error) {
    return { updates, out: null, error };
  } finally {
    doc.off("update", on);
  }
}

const screen = [
  { type: "shape", shape: "rect", x: 0, y: 0, width: 390, height: 60, style: { fill: "#101010" } },
  { type: "shape", shape: "ellipse", x: 20, y: 80, width: 48, height: 48, style: { fill: null, stroke: "#ffffff", strokeWidth: 2 } },
  { type: "text", text: "Inbox", x: 20, y: 16, width: 200, style: { fontSize: 20, color: "#ffffff" } },
  { type: "shape", shape: "rect", x: 20, y: 150, width: 350, height: 90, style: { fill: "#1e1e1e", radius: 16, opacity: 0.9 } },
  { type: "text", text: "Agents at work", style: { fontSize: 18, fontItemId: "font-1" } },
] as const;

async function agentFrame(ctx: ToolContext) {
  return ((await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" })) as { frameId: string }).frameId;
}

describe("add_elements", () => {
  it("writes a valid mixed batch in one transaction: one update, one undo step, ids in input order", async () => {
    const { ctx, doc, calls } = makeCtx();
    const frameId = await agentFrame(ctx);
    const um = new Y.UndoManager([doc.getMap("artboards"), doc.getMap("sections")], { trackedOrigins: new Set([ORIGIN]), captureTimeout: 0 });
    um.clear();
    const { updates, out, error } = await updatesDuring(doc, () => H.add_elements(ctx, { frameId, elements: [...screen] as never }));
    expect(error).toBeNull();
    expect(updates).toBe(1);
    const res = out as { frameId: string; added: number; nodes: { nodeId: string; type: string; x: number; y: number; width: number; height: number }[] };
    expect(res).toMatchObject({ frameId, added: 5 });
    const kids = frameChildren(doc, frameId);
    expect(kids.map((k) => k.id)).toEqual(res.nodes.map((n) => n.nodeId));
    expect(kids.map((k) => k.type)).toEqual(["shape", "shape", "text", "shape", "text"]);
    expect(kids[1]).toMatchObject({ shape: "ellipse", fill: null, stroke: "#ffffff", strokeWidth: 2 });
    expect(kids[3]).toMatchObject({ radius: 16, opacity: 0.9 });
    // add_text's rules: the font item resolves to its family (one fetch), the text without y goes below the layers before it.
    expect(kids[4]).toMatchObject({ type: "text", fontFamily: "Söhne", fontSize: 18 });
    expect(calls.filter((c) => c.includes("font-1"))).toHaveLength(1);
    expect(res.nodes[4]!.y).toBeGreaterThanOrEqual(240);
    expect(kids.every((k) => (k as { createdBy?: string }).createdBy === ORIGIN)).toBe(true);
    expect(ctx.budget.maker?.nodes).toBe(1 + 5);
    expect(um.undoStack).toHaveLength(1);
    um.undo();
    expect(frameChildren(doc, frameId)).toHaveLength(0);
  });

  it("matches add_text's default placement for consecutive texts with no y", async () => {
    const a = makeCtx();
    const fa = await agentFrame(a.ctx);
    await H.add_text(a.ctx, { frameId: fa, text: "One" });
    await H.add_text(a.ctx, { frameId: fa, text: "Two" });
    const b = makeCtx();
    const fb = await agentFrame(b.ctx);
    await H.add_elements(b.ctx, { frameId: fb, elements: [{ type: "text", text: "One" }, { type: "text", text: "Two" }] });
    const box = (doc: Y.Doc, f: string) => frameChildren(doc, f).map((k) => [k.width, k.height, k.fontSize]);
    expect(box(b.doc, fb)).toEqual(box(a.doc, fa));
    const y = (doc: Y.Doc, f: string) => frameChildren(doc, f).map((k) => k.top);
    const [a1, a2] = y(a.doc, fa);
    const [b1, b2] = y(b.doc, fb);
    expect(b2! - b1!).toBe(a2! - a1!);
  });

  it("an invalid element writes nothing, names each bad element by index and refunds the budget", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const before = Y.encodeStateAsUpdate(doc);
    const nodesBefore = ctx.budget.maker?.nodes;
    const elements = [
      screen[0],
      screen[2],
      { type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10, style: { color: "#ff0000" } },
      { type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10, style: { noFill: true } },
      { type: "text", text: "Bad font", style: { fontItemId: "img-1" } },
    ];
    const { updates, error } = await updatesDuring(doc, () => H.add_elements(ctx, { frameId, elements: elements as never }));
    const msg = (error as Error).message;
    expect(msg).toMatch(/^nothing was added: 3 of 5 elements are invalid\./);
    expect(msg).toContain("element 2 (shape): style key color does not apply to a shape node");
    expect(msg).toContain("element 3 (shape): style key noFill does not apply to a shape node");
    expect(msg).toContain("element 4 (text): item img-1 is not a font family with a font file");
    expect(msg).not.toMatch(/element [01] /);
    expect(updates).toBe(0);
    expect(frameChildren(doc, frameId)).toHaveLength(0);
    expect(Buffer.from(Y.encodeStateAsUpdate(doc)).equals(Buffer.from(before))).toBe(true);
    expect(ctx.budget.maker?.nodes).toBe(nodesBefore);
  });

  it("caps the named problems at five and counts the rest", async () => {
    const { ctx } = makeCtx();
    const frameId = await agentFrame(ctx);
    const bad = Array.from({ length: 8 }, () => ({ type: "shape", shape: "rect", x: 0, y: 0, width: 5, height: 5, style: { color: "#000000" } }));
    const err = await H.add_elements(ctx, { frameId, elements: bad as never }).catch((e: Error) => e);
    expect((err as Error).message.match(/element \d+ \(shape\)/g)).toHaveLength(5);
    expect((err as Error).message).toContain("and 3 more");
  });

  it("takes 1 to 50 elements (schema)", () => {
    const one = { type: "shape", shape: "rect", x: 0, y: 0, width: 5, height: 5 };
    const parse = (n: number) => AGENT_TOOL_INPUTS.add_elements.safeParse({ frameId: "f", elements: Array.from({ length: n }, () => one) }).success;
    expect(ADD_ELEMENTS_MAX).toBe(50);
    expect([parse(0), parse(1), parse(50), parse(51)]).toEqual([false, true, true, false]);
    // A shape needs its box; a text does not; a style key outside StylePatch is refused at the boundary.
    expect(AGENT_TOOL_INPUTS.add_elements.safeParse({ frameId: "f", elements: [{ type: "shape", shape: "rect", x: 0, y: 0 }] }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.add_elements.safeParse({ frameId: "f", elements: [{ type: "text", text: "Hi" }] }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.add_elements.safeParse({ frameId: "f", elements: [{ type: "text", text: "Hi", style: { glow: 1 } }] }).success).toBe(false);
  });

  it("holds a direct call to 1 to 50 elements before it takes any budget", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const nodes = ctx.budget.maker!.nodes;
    const one = { type: "shape", shape: "rect", x: 0, y: 0, width: 5, height: 5 };
    for (const n of [0, ADD_ELEMENTS_MAX + 1]) {
      const { updates, error } = await updatesDuring(doc, () => H.add_elements(ctx, { frameId, elements: Array.from({ length: n }, () => one) as never }));
      expect((error as Error).message).toBe(`add_elements takes 1 to 50 elements, got ${n}; split the batch into smaller calls`);
      expect(updates).toBe(0);
      expect(ctx.budget.maker!.nodes).toBe(nodes);
    }
    await H.add_elements(ctx, { frameId, elements: Array.from({ length: ADD_ELEMENTS_MAX }, () => one) as never });
    expect(frameChildren(doc, frameId)).toHaveLength(ADD_ELEMENTS_MAX);
  });

  it("refuses a batch whose texts total more than 20,000 characters, in the schema and in the handler", async () => {
    expect(ADD_ELEMENTS_TEXT_MAX).toBe(20_000);
    const texts = (lengths: number[]) => lengths.map((len) => ({ type: "text", text: "x".repeat(len) }));
    const atMax = texts([10_000, 10_000]);
    const over = texts([10_000, 9_999, 2]);
    const parse = (elements: unknown[]) => AGENT_TOOL_INPUTS.add_elements.safeParse({ frameId: "f", elements });
    expect(parse(atMax).success).toBe(true);
    const refused = parse(over);
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toBe("the texts in this add_elements call total 20001 characters, more than 20000; split the batch into smaller calls");
    // 50 texts at the per-text maximum: the call that could outgrow the runner's 256 KiB output line.
    expect(parse(texts(Array.from({ length: ADD_ELEMENTS_MAX }, () => 10_000))).success).toBe(false);

    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const nodes = ctx.budget.maker!.nodes;
    const { updates, error } = await updatesDuring(doc, () => H.add_elements(ctx, { frameId, elements: over as never }));
    expect((error as Error).message).toMatch(/total 20001 characters, more than 20000; split the batch/);
    expect(updates).toBe(0);
    expect(ctx.budget.maker!.nodes).toBe(nodes);
    // Shapes carry no text, so they do not count toward the total.
    await H.add_elements(ctx, { frameId, elements: [...atMax, screen[0]] as never });
    expect(frameChildren(doc, frameId)).toHaveLength(3);
  });

  it("takes the node budget for the whole batch and refuses a batch that would pass it", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    ctx.budget.maker!.nodes = MAKER_RUN_CAPS.nodes - 2;
    const three = [screen[0], screen[1], screen[3]];
    await expect(H.add_elements(ctx, { frameId, elements: three as never })).rejects.toThrow(/has 2 of its \d+ nodes left; send at most 2 elements/);
    expect(ctx.budget.maker!.nodes).toBe(MAKER_RUN_CAPS.nodes - 2);
    expect(frameChildren(doc, frameId)).toHaveLength(0);
    await H.add_elements(ctx, { frameId, elements: [screen[0], screen[1]] as never });
    expect(ctx.budget.maker!.nodes).toBe(MAKER_RUN_CAPS.nodes);
  });

  it("refunds the budget and writes nothing when the canvas size cap refuses the batch", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const capped = { ...ctx, config: { ...ctx.config, maxCardCanvasBytes: Y.encodeStateAsUpdate(doc).byteLength + 50 } };
    const nodes = ctx.budget.maker!.nodes;
    await expect(H.add_elements(capped, { frameId, elements: [...screen].slice(0, 4) as never })).rejects.toThrow(/cap|limit|large/i);
    expect(frameChildren(doc, frameId)).toHaveLength(0);
    expect(ctx.budget.maker!.nodes).toBe(nodes);
  });

  it("works only in frames this agent made or the user selected, never locked ones", async () => {
    const doc = createCanvasDoc();
    const userFrame = docCreateFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "local-user");
    docAddShape(doc, { frameId: userFrame, shape: "rect", width: 10, height: 10 }, "local-user");
    const { ctx } = makeCtx({ canvas: doc });
    await expect(H.add_elements(ctx, { frameId: userFrame, elements: [screen[0]] as never })).rejects.toThrow(/not selected/);
    expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
    const sel = makeCtx({ canvas: doc, selected: [userFrame] }).ctx;
    await H.add_elements(sel, { frameId: userFrame, elements: [screen[0], screen[2]] as never });
    expect(frameChildren(doc, userFrame)).toHaveLength(3);
    setLocked(doc, [userFrame], true, "local-user");
    await expect(H.add_elements(sel, { frameId: userFrame, elements: [screen[0]] as never })).rejects.toThrow(/locked/);
    expect(frameChildren(doc, userFrame)).toHaveLength(3);
  });

  it("is an active canvas write tool in the MCP list, with shape keys in add_shape's and add_elements' descriptions", () => {
    expect(AGENT_ACTIVE_TOOL_NAMES).toContain("add_elements");
    expect(CANVAS_WRITE_TOOLS).toContain("add_elements");
    expect(toolsForScope({ type: "canvas", canvasId: "main" })).toContain("add_elements");
    expect(toolsForScope({ type: "library" })).not.toContain("add_elements");
    for (const n of ["add_shape", "add_elements"] as const) {
      expect(TOOL_DESCRIPTIONS[n]).toContain("Shape style keys: fill (hex or null), stroke, strokeWidth, radius, opacity.");
      expect(TOOL_DESCRIPTIONS[n]).toMatch(/color, noFill or fontSize do not apply to a shape/);
    }
    expect(TOOL_DESCRIPTIONS.add_shape).toMatch(/use add_elements/);
    expect(TOOL_DESCRIPTIONS.add_elements).toContain("1–50 shapes and texts");
    expect(TOOL_DESCRIPTIONS.add_elements).toContain("The texts together hold at most 20,000 characters; split a longer batch.");
    expect(TOOL_DESCRIPTIONS.add_elements).toContain("the error names up to 5 bad elements by index");
  });
});
