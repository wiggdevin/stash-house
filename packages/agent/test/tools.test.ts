import { AGENT_ACTIVE_TOOL_NAMES, AGENT_TOOLS_PENDING, AGENT_TOOL_NAMES, CANVAS_WRITE_TOOLS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { buildServer, toolsForScope } from "../src/mcp-main";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS, takeMakerBudget, type ToolContext } from "../src/tools";

const settings = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas" }),
  STASH_AGENT_RUN: "r1",
};

describe("stash MCP scaffold", () => {
  it("has a handler and a description for every tool in the schema", () => {
    expect(Object.keys(TOOL_HANDLERS).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
    expect(Object.keys(TOOL_DESCRIPTIONS).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
  });

  it("reads a loopback config and refuses other hosts", () => {
    const c = readConfig(settings);
    expect(c.scope).toEqual({ type: "canvas", canvasId: "main" });
    expect(c.allowGeneration).toBe(false);
    expect(c.maxGenerations).toBe(4);
    expect(() => readConfig({ ...settings, STASH_API: "http://example.com:80/api" })).toThrow(/loopback/);
    expect(() => readConfig({ ...settings, STASH_AGENT_NAME: "Bad Name" })).toThrow();
  });

  it("offers canvas tools only in canvas scope", () => {
    expect(toolsForScope({ type: "canvas", canvasId: "main" })).toEqual(AGENT_ACTIVE_TOOL_NAMES);
    const lib = toolsForScope({ type: "library" });
    for (const t of CANVAS_WRITE_TOOLS) expect(lib).not.toContain(t);
    expect(lib).toContain("search_library");
  });

  it("never offers a pending maker tool (maker layer scaffold)", () => {
    for (const scope of [{ type: "canvas", canvasId: "main" } as const, { type: "library" } as const]) {
      for (const t of AGENT_TOOLS_PENDING) expect(toolsForScope(scope)).not.toContain(t);
    }
    // search_web_references went live on 2026-12-10 (library scope too: it needs no canvas).
    expect(AGENT_TOOLS_PENDING).not.toContain("search_web_references");
    expect(toolsForScope({ type: "library" })).toContain("search_web_references");
  });

  it("takeMakerBudget stops a run at its cap", () => {
    const ctx = { budget: { generations: 0, removals: 0 } } as unknown as ToolContext;
    for (let i = 0; i < 2; i++) takeMakerBudget(ctx, "renders");
    expect(() => takeMakerBudget(ctx, "renders")).toThrow(/renders limit/);
  });

  it("builds a server", () => {
    const ctx: ToolContext = { config: readConfig(settings), api: async () => new Response(null), canvas: null, budget: { generations: 0, removals: 0 } };
    expect(buildServer(ctx)).toBeTruthy();
  });
});
