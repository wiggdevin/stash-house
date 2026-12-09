// @vitest-environment node
/**
 * Dock intent decision 7 (amendment 2026-12-08, Neon audit D5): the capability lines in the run rules follow the tools
 * this run really has. No scope has an AI video generator; clip and motion makers exist on a canvas, not in library scope.
 */
import { describe, expect, it } from "vitest";
import type { ChatRequest } from "@stash/schema";
import { allowedTools, systemRules } from "@/agent-server/runner";

const req = (type: "canvas" | "library"): ChatRequest => ({
  scope: type === "canvas" ? { type: "canvas", canvasId: "c1" } : { type: "library" },
  message: "Okay, use the proper create more video, please.",
  context: { surface: type, selectedNodeIds: [], itemIds: [] },
});

describe("video capability lines follow allowedTools (decision 7)", () => {
  it("canvas: make_clip and render_motion are offered, AI video generation is not", () => {
    const tools = allowedTools(req("canvas"));
    expect(tools.has("make_clip")).toBe(true);
    expect(tools.has("render_motion")).toBe(true);
    const rules = systemRules(req("canvas"), true);
    expect(rules).toMatch(/no AI video generator/i);
    expect(rules).toMatch(/make_clip/);
    expect(rules).toMatch(/render_motion/);
  });

  it("library: the makers are not in this scope, and the rules say they work on a canvas", () => {
    const tools = allowedTools(req("library"));
    expect(tools.has("make_clip")).toBe(false);
    expect(tools.has("render_motion")).toBe(false);
    const rules = systemRules(req("library"), true);
    expect(rules).toMatch(/no AI video generator/i);
    expect(rules).toMatch(/on a canvas/i);
    expect(rules).not.toMatch(/cannot generate new video or cut clips/i);
  });
});
