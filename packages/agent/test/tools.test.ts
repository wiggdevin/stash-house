import { AGENT_ACTIVE_TOOL_NAMES, AGENT_TOOL_NAMES, AGENT_TOOLS_PENDING, CANVAS_WRITE_TOOLS, MAKER_TOOL_INPUTS, WORKSPACE_AGENT_TOOLS } from "@stash/schema";
import { createCanvasDoc, listItemNodes, obstacles, ops } from "@stash/doc";
import { describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/config";
import { buildServer, registeredTools, toolsForScope } from "../src/mcp-main";
import { bandOf, placeInBand } from "../src/placement";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS, takeMakerBudget, type ToolContext } from "../src/tools";
import { BASE_ENV, makeTestCtx, withMcpClient } from "./helpers";

describe("stash MCP scaffold & google mode", () => {
  it("registers handler/description for every schema tool, validates config, scopes, pending tools & budgets", () => {
    expect(Object.keys(TOOL_HANDLERS).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
    expect(Object.keys(TOOL_DESCRIPTIONS).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
    const c = readConfig(BASE_ENV);
    expect(c).toMatchObject({ scope: { type: "canvas", canvasId: "main" }, allowGeneration: false, maxGenerations: 4 });
    expect(() => readConfig({ ...BASE_ENV, STASH_API: "http://example.com:80/api" })).toThrow(/loopback/);
    expect(() => readConfig({ ...BASE_ENV, STASH_AGENT_NAME: "Bad Name" })).toThrow();

    expect(toolsForScope({ type: "canvas", canvasId: "main" })).toEqual(AGENT_ACTIVE_TOOL_NAMES);
    const lib = toolsForScope({ type: "library" });
    for (const t of CANVAS_WRITE_TOOLS) expect(lib).not.toContain(t);
    expect(lib).toContain("search_library");
    for (const scope of [{ type: "canvas", canvasId: "main" } as const, { type: "library" } as const]) {
      for (const t of AGENT_TOOLS_PENDING) expect(toolsForScope(scope)).not.toContain(t);
    }
    expect(AGENT_TOOLS_PENDING).not.toContain("search_web_references");
    expect(lib).toContain("search_web_references");

    const ctx = { config: {}, budget: { generations: 0, removals: 0 } } as unknown as ToolContext;
    for (let i = 0; i < 2; i++) takeMakerBudget(ctx, "renders");
    expect(() => takeMakerBudget(ctx, "renders")).toThrow(/renders limit/);
    expect(buildServer(makeTestCtx({ canvas: null }).ctx)).toBeTruthy();
  });

  it("Google MCP intersects advertised tools, fails closed without a run list, and refuses maker calls", async () => {
    const { ctx } = makeTestCtx({ mode: "google", tools: AGENT_ACTIVE_TOOL_NAMES, maxGenerations: 0, maxRemovals: 1 });
    const denied = [...Object.keys(MAKER_TOOL_INPUTS).filter((n) => n !== "search_web_references"), ...WORKSPACE_AGENT_TOOLS, "estimate_generation", "generate_image", "remix_image", "get_generation", "set_text", "replace_image"];
    const names = registeredTools(ctx.config);
    expect(names.some((n) => denied.includes(n))).toBe(false);
    expect(names).toContain("place_item");
    expect(registeredTools({ ...ctx.config, tools: null })).toEqual([]);

    const api = vi.fn();
    const doc = createCanvasDoc();
    try {
      await withMcpClient({ ...ctx, api, canvas: doc }, async (client) => {
        let refused = false;
        try { refused = (await client.callTool({ name: "get_facets", arguments: {} })).isError === true; } catch { refused = true; }
        expect(refused).toBe(true);
        expect(api).not.toHaveBeenCalled();
        expect(listItemNodes(doc)).toHaveLength(0);
      });
    } finally { doc.destroy(); }
  });
});

describe("placement: bandOf & placeInBand", () => {
  const band = { x: 0, y: 0, width: 1000, height: 600 };
  const size = { width: 200, height: 200 };
  const inside = (c: { x: number; y: number }, b = band) =>
    c.x - size.width / 2 >= b.x && c.x + size.width / 2 <= b.x + b.width && c.y - size.height / 2 >= b.y && c.y + size.height / 2 <= b.y + b.height;
  const clear = (doc: ReturnType<typeof createCanvasDoc>, c: { x: number; y: number }) =>
    obstacles(doc).every((o) => c.x + size.width / 2 <= o.left || c.x - size.width / 2 >= o.left + o.width || c.y + size.height / 2 <= o.top || c.y - size.height / 2 >= o.top + o.height);

  it("bandOf validates finite positive rectangles", () => {
    expect(bandOf({ x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    for (const bad of [undefined, null, { x: 1, y: 2, width: 0, height: 4 }, { x: Number.NaN, y: 2, width: 3, height: 4 }, { x: "1", y: 2, width: 3, height: 4 }]) {
      expect(bandOf(bad)).toBeNull();
    }
  });

  it("placeInBand centres, dodges obstacles, stays inside crowded bands, oversized nodes, and panned bands", () => {
    expect(placeInBand(createCanvasDoc(), band, size)).toEqual({ x: 500, y: 300 });
    expect(placeInBand(createCanvasDoc(), { x: 0, y: 0, width: 100, height: 100 }, size)).toEqual({ x: 50, y: 50 });

    const d1 = createCanvasDoc();
    ops.placeItem(d1, { itemId: "a", itemKind: "image", x: 500, y: 300, width: 300, height: 300 }, "local-user");
    const at1 = placeInBand(d1, band, size);
    expect(inside(at1)).toBe(true);
    expect(clear(d1, at1)).toBe(true);

    const d2 = createCanvasDoc();
    for (let x = 100; x <= 900; x += 200) for (let y = 100; y <= 500; y += 200) if (!(x === 100 && y === 300)) ops.placeItem(d2, { itemId: `n${x}${y}`, itemKind: "image", x, y, width: 200, height: 200 }, "local-user");
    const at2 = placeInBand(d2, band, size);
    expect(inside(at2)).toBe(true);
    expect(at2.x).toBeLessThan(250);
    expect(Math.abs(at2.y - 300)).toBeLessThan(60);

    const d3 = createCanvasDoc();
    ops.placeItem(d3, { itemId: "a", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, "local-user");
    expect(placeInBand(d3, { x: 5000, y: -3000, width: 800, height: 500 }, size)).toEqual({ x: 5400, y: -2750 });
  });
});
