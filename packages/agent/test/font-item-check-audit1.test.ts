/**
 * Audit 2026-12-15 (canvas.ts:323/328): a text style's fontItemId is always resolved before a write, also when
 * fontFamily is given; an empty id is refused. add_text, add_elements and set_style follow the same rule, so the sync
 * server's font binding check (doc validate.ts bindingProblem) never sees an unchecked id.
 */
import { createCanvasDoc, frameChildren } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

const items: Record<string, unknown> = {
  "font-1": { id: "font-1", kind: "font-family", title: "Söhne", cover: null, assets: [], payload: { family: "Söhne", files: [{ label: "Regular", media: { root: "library", path: "f/s.woff2" }, style: "normal", format: "woff2", variable: false }] } },
  "img-1": { id: "img-1", kind: "image", title: "Not a font", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 20, height: 10 } },
};

function makeCtx() {
  const calls: string[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }),
    canvas: createCanvasDoc(),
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

async function agentFrame(ctx: ToolContext) {
  return ((await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" })) as { frameId: string }).frameId;
}

/** Runs `fn` and reports whether the doc changed and the error, if any. */
async function attempt(doc: Y.Doc, fn: () => Promise<unknown>) {
  const before = Buffer.from(Y.encodeStateAsUpdate(doc));
  const error = await fn().then(() => null, (e: unknown) => e as Error);
  return { error, unchanged: Buffer.from(Y.encodeStateAsUpdate(doc)).equals(before) };
}

describe("fontItemId is always checked (audit 2026-12-15)", () => {
  it("add_elements: a non-font, unknown or empty fontItemId next to fontFamily is that element's problem; nothing is written", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const nodesBefore = ctx.budget.maker?.nodes;
    const elements = [
      { type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 },
      { type: "text", text: "Image as font", style: { fontItemId: "img-1", fontFamily: "Inter" } },
      { type: "text", text: "Unknown font", style: { fontItemId: "nope-1", fontFamily: "Inter" } },
      { type: "text", text: "Empty id", style: { fontItemId: "" } },
    ];
    const { error, unchanged } = await attempt(doc, () => H.add_elements(ctx, { frameId, elements: elements as never }));
    expect(error?.message).toMatch(/^nothing was added: 3 of 4 elements are invalid\./);
    expect(error?.message).toContain("element 1 (text): item img-1 is not a font family with a font file");
    expect(error?.message).toContain("element 2 (text): item nope-1 not found");
    expect(error?.message).toMatch(/element 3 \(text\): fontItemId must be a font item id/);
    expect(unchanged).toBe(true);
    expect(ctx.budget.maker?.nodes).toBe(nodesBefore);
  });

  it("add_elements: a valid font with its own fontFamily keeps that family and still fetches the font once", async () => {
    const { ctx, doc, calls } = makeCtx();
    const frameId = await agentFrame(ctx);
    await H.add_elements(ctx, { frameId, elements: [
      { type: "text", text: "A", style: { fontItemId: "font-1", fontFamily: "Söhne Custom" } },
      { type: "text", text: "B", style: { fontItemId: "font-1" } },
    ] as never });
    const kids = frameChildren(doc, frameId);
    expect(kids[0]).toMatchObject({ fontItemId: "font-1", fontFamily: "Söhne Custom" });
    expect(kids[1]).toMatchObject({ fontItemId: "font-1", fontFamily: "Söhne" });
    expect(calls.filter((c) => c.includes("font-1"))).toHaveLength(1);
  });

  it("add_text: a non-font fontItemId with fontFamily, and an empty id, are refused before any write", async () => {
    const { ctx, doc } = makeCtx();
    const frameId = await agentFrame(ctx);
    const nodesBefore = ctx.budget.maker?.nodes;
    const a = await attempt(doc, () => H.add_text(ctx, { frameId, text: "x", style: { fontItemId: "img-1", fontFamily: "Inter" } }));
    expect(a.error?.message).toMatch(/item img-1 is not a font family/);
    expect(a.unchanged).toBe(true);
    const b = await attempt(doc, () => H.add_text(ctx, { frameId, text: "x", style: { fontItemId: "" } }));
    expect(b.error?.message).toMatch(/fontItemId must be a font item id/);
    expect(b.unchanged).toBe(true);
    expect(ctx.budget.maker?.nodes).toBe(nodesBefore);
  });

  it("set_style: a non-font or empty fontItemId is refused before any write; a font sets its family; null clears with no fetch", async () => {
    const { ctx, doc, calls } = makeCtx();
    const frameId = await agentFrame(ctx);
    const { nodeId } = (await H.add_text(ctx, { frameId, text: "Title" })) as { nodeId: string };
    const bad = await attempt(doc, () => H.set_style(ctx, { nodeIds: [nodeId], style: { fontItemId: "img-1" } }));
    expect(bad.error?.message).toMatch(/item img-1 is not a font family/);
    expect(bad.unchanged).toBe(true);
    const empty = await attempt(doc, () => H.set_style(ctx, { nodeIds: [nodeId], style: { fontItemId: "", fontFamily: "Inter" } }));
    expect(empty.error?.message).toMatch(/fontItemId must be a font item id/);
    expect(empty.unchanged).toBe(true);
    await H.set_style(ctx, { nodeIds: [nodeId], style: { fontItemId: "font-1" } });
    expect(frameChildren(doc, frameId)[0]).toMatchObject({ fontItemId: "font-1", fontFamily: "Söhne" });
    const fetches = calls.length;
    await H.set_style(ctx, { nodeIds: [nodeId], style: { fontItemId: null, fontFamily: "Inter Variable" } });
    expect(frameChildren(doc, frameId)[0]).toMatchObject({ fontItemId: null, fontFamily: "Inter Variable" });
    expect(calls.length).toBe(fetches);
  });
});
