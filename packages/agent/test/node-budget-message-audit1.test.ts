/** Audit 2026-12-15 (canvas.ts:323): a batch over the remaining node budget says how many nodes are left. */
import { createCanvasDoc } from "@stash/doc";
import { MAKER_RUN_CAPS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

function makeCtx() {
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }),
    canvas: createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    async api() {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
  return { ctx };
}

async function agentFrame(ctx: ToolContext) {
  return ((await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" })) as { frameId: string }).frameId;
}

describe("node budget message (audit 2026-12-15, canvas.ts:323)", () => {
  it("a batch over the remaining budget says how many nodes are left and how many elements to send", async () => {
    const { ctx } = makeCtx();
    const frameId = await agentFrame(ctx);
    ctx.budget.maker!.nodes = MAKER_RUN_CAPS.nodes - 20;
    const fifty = Array.from({ length: 50 }, (_, i) => ({ type: "shape", shape: "rect", x: i, y: 0, width: 5, height: 5 }));
    await expect(H.add_elements(ctx, { frameId, elements: fifty as never })).rejects.toThrow(
      `this run has 20 of its ${MAKER_RUN_CAPS.nodes} nodes left; send at most 20 elements`,
    );
    expect(ctx.budget.maker!.nodes).toBe(MAKER_RUN_CAPS.nodes - 20);
    ctx.budget.maker!.nodes = MAKER_RUN_CAPS.nodes;
    await expect(H.add_elements(ctx, { frameId, elements: fifty.slice(0, 2) as never })).rejects.toThrow(/has used its nodes limit/);
  });

  it("apply_palette with swatches over the remaining budget says how many nodes are left and how many it needs", async () => {
    const { ctx } = makeCtx();
    const frameId = await agentFrame(ctx);
    ctx.budget.maker!.nodes = MAKER_RUN_CAPS.nodes - 5;
    await expect(H.apply_palette(ctx, { frameId, swatches: ["#112233"], addSwatches: true })).rejects.toThrow(
      `this run has 5 of its ${MAKER_RUN_CAPS.nodes} nodes left; this call needs 12`,
    );
    expect(ctx.budget.maker!.nodes).toBe(MAKER_RUN_CAPS.nodes - 5);
  });

  it("a flush that rejects after the write keeps the batch's nodes counted (the write is in the doc)", async () => {
    const { ctx } = makeCtx();
    const frameId = await agentFrame(ctx);
    const before = ctx.budget.maker!.nodes!;
    ctx.flush = () => Promise.reject(new Error("the sync server did not confirm the write"));
    const two = [{ type: "shape", shape: "rect", x: 0, y: 0, width: 5, height: 5 }, { type: "shape", shape: "rect", x: 9, y: 0, width: 5, height: 5 }];
    await expect(H.add_elements(ctx, { frameId, elements: two as never })).rejects.toThrow(/did not confirm/);
    expect(ctx.budget.maker!.nodes).toBe(before + 2);
  });
});
