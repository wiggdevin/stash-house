/**
 * Regression tests for M15: build_site agrees with get_selection/view_items on every selected reference
 * (past 20, including tray picks and selected frame layers, excluding pending placeholders), enforces shared
 * constants stated in the tool description, and reports all direction errors (including unknown refs and
 * over-long patterns) in one reply.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { addLayer, createCanvasDoc, createFrame, LOCAL, ops, placeGenerationPlaceholder, remove, root } from "@stash/doc";
import {
  SITE_DIRECTION_PATTERN_MAX,
  SITE_DIRECTION_PATTERNS_MIN,
  SITE_DIRECTION_REFS_MAX,
  SITE_DIRECTION_SKIP_MAX,
  SITE_DIRECTION_TYPE_MAX,
  SITE_MAKER_TOOL_INPUTS,
} from "@stash/schema";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/mcp-main";
import { handlers } from "../src/maker/site";
import { SELECTION_PAGE, TOOL_DESCRIPTIONS, TOOL_HANDLERS, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "f".repeat(32);
const NOW = "2026-12-13T00:00:00.000Z";

function makeCtx(count: number, opts: { allowBuild?: boolean; picks?: string[]; layers?: string[]; placeholders?: string[] } = {}): { ctx: ToolContext; itemIds: string[]; nodeIds: string[] } {
  const doc = createCanvasDoc();
  const nodeIds: string[] = [];
  const itemIds: string[] = [];
  for (let i = 1; i <= count; i++) {
    const itemId = `item-${String(i).padStart(2, "0")}`;
    itemIds.push(itemId);
    const nid = ops.placeItem(
      doc,
      { itemId, itemKind: "image", x: i * 100, y: 0, width: 80, height: 80, cache: { title: `Ref ${i}`, cover: null, width: 80, height: 80 } },
      LOCAL,
    );
    nodeIds.push(nid);
  }
  if (opts.layers?.length) {
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Syn frame", x: 0, y: 1200 }, LOCAL);
    for (const [k, itemId] of opts.layers.entries()) {
      nodeIds.push(
        addLayer(doc, { frameId, itemId, itemKind: "image", part: null, media: { root: "store", path: `${itemId}/img.png` }, mediaKind: "image", x: k * 10, y: 0, width: 100, height: 100 }, LOCAL),
      );
    }
  }
  for (const [k, itemId] of (opts.placeholders ?? []).entries()) {
    nodeIds.push(
      placeGenerationPlaceholder(doc, { itemId, jobId: `job_${k}`, name: "Pending", width: 120, height: 120, x: k * 200, y: 2400 }, "agent:chat.c_test"),
    );
  }
  const page = { path: "index", title: "Home", file: "index.html" };
  const version = { rev: 1, kind: "build", createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 10, fromRev: null, warnings: [], source: "spec" };
  const ctx: ToolContext = {
    config: {
      api: "http://127.0.0.1:1/api",
      sync: "ws://127.0.0.1:1",
      agentName: "chat.c_test",
      scope: { type: "canvas", canvasId: "test-canvas" },
      context: {
        surface: "canvas",
        selectedNodeIds: nodeIds,
        itemIds,
        ...(opts.picks?.length ? { picks: opts.picks.map((itemId) => ({ itemId, role: "component" as const })) } : {}),
      },
      runId: "r_0123456789abcdef0123456789abcdef",
      allowGeneration: false,
      maxGenerations: 0,
      maxRemovals: 10,
      mode: "open",
    },
    api: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (path.startsWith("/items/")) {
        const id = decodeURIComponent(path.slice(7));
        return new Response(JSON.stringify({ item: { id, kind: "image", title: id, tags: [], colors: ["#112233", "#ddeeff"] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && path === "/agent/view") {
        const body = init?.body ? JSON.parse(String(init.body)) : { items: [] };
        const images = (body.items ?? []).map((i: { itemId: string; part?: string | null }) => ({
          itemId: i.itemId,
          part: i.part ?? null,
          title: i.itemId,
          width: 100,
          height: 100,
          data: "AA==",
          mimeType: "image/jpeg",
        }));
        return Response.json({ images, skipped: [] });
      }
      if (opts.allowBuild) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (method === "POST" && path === "/makes") {
          return Response.json({ make: { id: MAKE, canvasId: "test-canvas", frameId: body.frameId, makeType: "site", title: "Sample Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW } }, { status: 201 });
        }
        if (method === "POST" && path === `/makes/${MAKE}/site/build`) {
          return Response.json({ state: { makeId: MAKE, title: "Sample Site", canvasId: "test-canvas", frameId: "f", rev: 1, pages: [page], versions: [version], spec: null, lastExport: null }, version });
        }
        if (method === "GET" && path.startsWith(`/makes/${MAKE}/site`)) {
          return Response.json({ makeId: MAKE, rev: 1, title: "Sample Site", pages: [{ path: "index", title: "Home", sections: [] }], fragments: [], theme: { palette: [], fonts: [], colors: [], named: [] } });
        }
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    },
    canvas: doc,
    budget: { generations: 0, removals: 0 },
  };
  return { ctx, itemIds, nodeIds };
}

const samplePages = [
  {
    path: "index",
    title: "Home",
    sections: [
      { key: "hero", name: "Hero", html: "<section><h1>Title</h1></section>" },
      { key: "work", name: "Work", html: "<section><p>Work</p></section>" },
      { key: "contact", name: "Contact", html: "<section><p>Contact</p></section>" },
    ],
  },
];

describe("M15: build_site >20 references and validation rules", () => {
  it("recognizes selected item #25 instead of rejecting it as not in the selection", async () => {
    const { ctx, itemIds } = makeCtx(25);
    // Pick 20 items including the 25th selected item.
    const chosen = [...itemIds.slice(0, 19), itemIds[24]!];
    const input = {
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: chosen.map((id, idx) => (idx === 0 ? { itemId: id, takes: ["palette" as const] } : { itemId: id, takes: ["mood" as const] })),
        palette: { source: "derived" as const, from: chosen[0] },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "airy" as const,
        sections: [
          { key: "hero", pattern: "full-bleed hero" },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    };
    let errorMsg = "";
    try {
      await handlers.build_site(ctx, input as never);
    } catch (e) {
      errorMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errorMsg).not.toMatch(/not in the selection/);
  });

  it("accepts a 45-character layout pattern description in direction.sections[].pattern", () => {
    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.safeParse({
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: [{ itemId: "item-01", takes: ["mood"] }],
        palette: { source: "default" },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular",
        sections: [
          { key: "hero", pattern: "asymmetric editorial hero with kinetic headline" },
          { key: "work", pattern: "two-column gallery" },
          { key: "contact", pattern: "minimal footer" },
        ],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("reports all direction errors at once instead of stopping at the first check", async () => {
    const { ctx, itemIds } = makeCtx(3);
    const input = {
      title: "Sample Site",
      pages: samplePages,
      direction: {
        // Missing item-03 AND all 3 sections use the same pattern (only 1 distinct pattern < 3).
        refs: [
          { itemId: itemIds[0]!, takes: ["mood" as const] },
          { itemId: itemIds[1]!, takes: ["layout" as const] },
        ],
        palette: { source: "default" as const },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular" as const,
        sections: [
          { key: "hero", pattern: "centered" },
          { key: "work", pattern: "centered" },
          { key: "contact", pattern: "centered" },
        ],
      },
    };
    let errorMsg = "";
    try {
      await handlers.build_site(ctx, input as never);
    } catch (e) {
      errorMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errorMsg).toMatch(/leaves out/);
    expect(errorMsg).toMatch(/different patterns/);
  });

  it("accepts and builds with all 38 selected references (matching get_selection paging)", async () => {
    const { ctx, itemIds } = makeCtx(38, { allowBuild: true });
    const p1 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    const p2 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, { offset: p1.nextOffset } as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect([...p1.items, ...p2.items].map((i: { id: string }) => i.id)).toEqual(itemIds);

    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse({
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: itemIds.map((itemId, idx) => (idx < 8 ? { itemId, takes: ["mood"] } : { itemId, skip: "reserved for another riff" })),
        palette: { source: "default" },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular",
        sections: [
          { key: "hero", pattern: "full-bleed hero" },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    });
    const out = JSON.parse(String(await handlers.build_site(ctx, parsed)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.rev).toBe(1);
    expect(out.direction.refs).toHaveLength(38);
  });

  it("shares the exact resolver with get_selection: picks and frame layers count, pending placeholders stay out, frozen list survives mid-run deletes", async () => {
    const { ctx, nodeIds } = makeCtx(1, { allowBuild: true, picks: ["pick-01"], layers: ["layer-01"], placeholders: ["pending-01"] });
    const p1 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(p1.items.map((i: { id: string }) => i.id)).toEqual(["item-01", "pick-01", "layer-01"]);

    // Delete the canvas node for layer-01 after get_selection froze the selection: build_site still agrees with get_selection.
    remove(ctx.canvas!, [nodeIds[1]!], LOCAL);
    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse({
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: [
          { itemId: "item-01", takes: ["mood"] },
          { itemId: "pick-01", takes: ["layout"] },
          { itemId: "layer-01", takes: ["imagery"] },
        ],
        palette: { source: "default" },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular",
        sections: [
          { key: "hero", pattern: "full-bleed hero" },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    });
    const out = JSON.parse(String(await handlers.build_site(ctx, parsed)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.rev).toBe(1);
  });

  it("freezes selection on first view_items (no ids) so replacing a selected layer's image mid-run does not make build_site refuse it", async () => {
    const { ctx, nodeIds } = makeCtx(0, { allowBuild: true, layers: ["layer-orig"] });
    const viewed = (await TOOL_HANDLERS.view_items(ctx, {} as never)) as { meta: { shown: { itemId: string }[] } };
    expect(viewed.meta.shown.map((s) => s.itemId)).toEqual(["layer-orig"]);

    // Replace the selected layer's image after view_items resolved the selection.
    ctx.canvas!.transact(() => {
      (root(ctx.canvas!, "artboards").get(nodeIds[0]!) as { set(k: string, v: unknown): void }).set("itemId", "layer-next");
    }, LOCAL);

    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse({
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: [{ itemId: "layer-orig", takes: ["mood"] }],
        palette: { source: "default" },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular",
        sections: [
          { key: "hero", pattern: "full-bleed hero" },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    });
    const out = JSON.parse(String(await handlers.build_site(ctx, parsed)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.rev).toBe(1);

    // Page 0 of get_selection still refreshes the frozen selection.
    const refreshed = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(refreshed.items.map((i: { id: string }) => i.id)).toEqual(["layer-next"]);
  });

  it("freezes selection on first get_selection({ offset: 20 }) so replacing a selected layer's image mid-run does not make build_site refuse it", async () => {
    const layers = Array.from({ length: 21 }, (_, i) => `layer-${String(i).padStart(2, "0")}`);
    const { ctx, nodeIds } = makeCtx(0, { allowBuild: true, layers });
    const page2 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, { offset: 20 } as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(page2.items.map((i: { id: string }) => i.id)).toEqual(["layer-20"]);

    // Replace the 21st layer's image after get_selection({ offset: 20 }) resolved the selection.
    ctx.canvas!.transact(() => {
      (root(ctx.canvas!, "artboards").get(nodeIds[20]!) as { set(k: string, v: unknown): void }).set("itemId", "layer-next");
    }, LOCAL);

    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse({
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: layers.map((itemId) => ({ itemId, takes: ["mood"] })),
        palette: { source: "default" },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular",
        sections: [
          { key: "hero", pattern: "full-bleed hero" },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    });
    const out = JSON.parse(String(await handlers.build_site(ctx, parsed)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.rev).toBe(1);

    // Page 0 of get_selection still refreshes the frozen selection.
    const p1 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    const p2 = JSON.parse(String(await TOOL_HANDLERS.get_selection(ctx, { offset: p1.nextOffset } as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(p2.items.map((i: { id: string }) => i.id)).toEqual(["layer-next"]);
  });

  it("returns both unknown refs and an over-long pattern together in one error (direct and over MCP)", async () => {
    const { ctx, itemIds } = makeCtx(2);
    const overLen = SITE_DIRECTION_PATTERN_MAX + 15;
    const rawArgs = {
      title: "Sample Site",
      pages: samplePages,
      direction: {
        refs: [
          { itemId: itemIds[0]!, takes: ["mood" as const] },
          { itemId: itemIds[1]!, takes: ["layout" as const] },
          { itemId: "unknown-alpha", takes: ["mood" as const] },
          { itemId: "unknown-beta", takes: ["imagery" as const] },
        ],
        palette: { source: "default" as const },
        typePair: { display: "Inter", body: "Inter" },
        spacing: "regular" as const,
        sections: [
          { key: "hero", pattern: "p".repeat(overLen) },
          { key: "work", pattern: "editorial grid" },
          { key: "contact", pattern: "split footer" },
        ],
      },
    };

    // 1. Direct handler call with schema-parsed input.
    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse(rawArgs);
    let directErr = "";
    try {
      await handlers.build_site(ctx, parsed);
    } catch (e) {
      directErr = e instanceof Error ? e.message : String(e);
    }
    expect(directErr).toContain("unknown-alpha");
    expect(directErr).toContain("unknown-beta");
    expect(directErr).toMatch(/not in the selection.*fixed.*sent.*select.*send again.*without/i);
    expect(directErr).toContain(String(overLen));
    expect(directErr).toContain(String(SITE_DIRECTION_PATTERN_MAX));
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);

    // 2. End-to-end through the MCP server (McpServer Zod validation -> build_site handler).
    const mcpCtx = makeCtx(2).ctx;
    const server = buildServer(mcpCtx);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = (await client.callTool({ name: "build_site", arguments: rawArgs })) as { isError?: boolean; content: { type: string; text?: string }[] };
    const mcpErr = res.content.map((c) => c.text ?? "").join("\n");
    expect(res.isError).toBe(true);
    expect(mcpErr).toContain("unknown-alpha");
    expect(mcpErr).toContain("unknown-beta");
    expect(mcpErr).toContain("not in the selection");
    expect(mcpErr).toContain(String(overLen));
    expect(mcpErr).toContain(String(SITE_DIRECTION_PATTERN_MAX));
    expect(mcpCtx.budget.maker?.siteBuilds ?? 0).toBe(0);
    await Promise.all([client.close(), server.close()]);
  });

  async function expectCombinedError(selectedCount: number, rawArgs: Record<string, unknown>, mustContain: readonly string[]) {
    // 1. Direct handler call with schema-parsed input.
    const { ctx } = makeCtx(selectedCount);
    const parsed = SITE_MAKER_TOOL_INPUTS.build_site.parse(rawArgs);
    let directErr = "";
    try {
      await handlers.build_site(ctx, parsed);
    } catch (e) {
      directErr = e instanceof Error ? e.message : String(e);
    }
    for (const token of ["unknown-alpha", "unknown-beta", "not in the selection", ...mustContain]) {
      expect(directErr).toContain(token);
    }
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);

    // 2. End-to-end through the MCP server.
    const mcpCtx = makeCtx(selectedCount).ctx;
    const server = buildServer(mcpCtx);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = (await client.callTool({ name: "build_site", arguments: rawArgs })) as { isError?: boolean; content: { type: string; text?: string }[] };
    const mcpErr = res.content.map((c) => c.text ?? "").join("\n");
    expect(res.isError).toBe(true);
    for (const token of ["unknown-alpha", "unknown-beta", "not in the selection", ...mustContain]) {
      expect(mcpErr).toContain(token);
    }
    expect(mcpCtx.budget.maker?.siteBuilds ?? 0).toBe(0);
    await Promise.all([client.close(), server.close()]);
  }

  it("reports two unknown ids together with an over-long skip reason (direct and over MCP)", async () => {
    const skipLen = SITE_DIRECTION_SKIP_MAX + 1;
    await expectCombinedError(
      2,
      {
        title: "Sample Site",
        pages: samplePages,
        direction: {
          refs: [
            { itemId: "item-01", skip: "s".repeat(skipLen) },
            { itemId: "item-02", takes: ["layout"] },
            { itemId: "unknown-alpha", takes: ["mood"] },
            { itemId: "unknown-beta", takes: ["imagery"] },
          ],
          palette: { source: "default" },
          typePair: { display: "Inter", body: "Inter" },
          spacing: "regular",
          sections: [
            { key: "hero", pattern: "full-bleed hero" },
            { key: "work", pattern: "editorial grid" },
            { key: "contact", pattern: "split footer" },
          ],
        },
      },
      [String(skipLen), String(SITE_DIRECTION_SKIP_MAX)],
    );
  });

  it("reports two unknown ids together with an over-long body type (direct and over MCP)", async () => {
    const typeLen = SITE_DIRECTION_TYPE_MAX + 1;
    await expectCombinedError(
      2,
      {
        title: "Sample Site",
        pages: samplePages,
        direction: {
          refs: [
            { itemId: "item-01", takes: ["mood"] },
            { itemId: "item-02", takes: ["layout"] },
            { itemId: "unknown-alpha", takes: ["mood"] },
            { itemId: "unknown-beta", takes: ["imagery"] },
          ],
          palette: { source: "default" },
          typePair: { display: "Inter", body: "b".repeat(typeLen) },
          spacing: "regular",
          sections: [
            { key: "hero", pattern: "full-bleed hero" },
            { key: "work", pattern: "editorial grid" },
            { key: "contact", pattern: "split footer" },
          ],
        },
      },
      ["typePair.body", String(typeLen), String(SITE_DIRECTION_TYPE_MAX)],
    );
  });

  it("reports two unknown ids together with a duplicate ref id (direct and over MCP)", async () => {
    await expectCombinedError(
      2,
      {
        title: "Sample Site",
        pages: samplePages,
        direction: {
          refs: [
            { itemId: "item-01", takes: ["mood"] },
            { itemId: "item-01", takes: ["type"] },
            { itemId: "item-02", takes: ["layout"] },
            { itemId: "unknown-alpha", takes: ["mood"] },
            { itemId: "unknown-beta", takes: ["imagery"] },
          ],
          palette: { source: "default" },
          typePair: { display: "Inter", body: "Inter" },
          spacing: "regular",
          sections: [
            { key: "hero", pattern: "full-bleed hero" },
            { key: "work", pattern: "editorial grid" },
            { key: "contact", pattern: "split footer" },
          ],
        },
      },
      ["item-01", "more than once"],
    );
  });

  it("reports two unknown ids together with 501 refs (direct and over MCP)", async () => {
    const selectedCount = SITE_DIRECTION_REFS_MAX - 1;
    const refs = [
      ...Array.from({ length: selectedCount }, (_, i) => ({ itemId: `item-${String(i + 1).padStart(2, "0")}`, takes: ["mood"] })),
      { itemId: "unknown-alpha", takes: ["mood"] },
      { itemId: "unknown-beta", takes: ["imagery"] },
    ];
    await expectCombinedError(
      selectedCount,
      {
        title: "Sample Site",
        pages: samplePages,
        direction: {
          refs,
          palette: { source: "default" },
          typePair: { display: "Inter", body: "Inter" },
          spacing: "regular",
          sections: [
            { key: "hero", pattern: "full-bleed hero" },
            { key: "work", pattern: "editorial grid" },
            { key: "contact", pattern: "split footer" },
          ],
        },
      },
      [String(SITE_DIRECTION_REFS_MAX + 1), String(SITE_DIRECTION_REFS_MAX)],
    );
  });

  it("states every real direction limit in build_site's tool description within the 4,000-char cap", () => {
    const d = TOOL_DESCRIPTIONS.build_site;
    expect(d.length).toBeLessThanOrEqual(4000);
    expect(d).toContain(String(SITE_DIRECTION_REFS_MAX));
    expect(d).toContain(String(SITE_DIRECTION_PATTERN_MAX));
    expect(d).toContain(String(SITE_DIRECTION_SKIP_MAX));
    expect(d).toContain(String(SITE_DIRECTION_TYPE_MAX));
    expect(d).toContain(String(SITE_DIRECTION_PATTERNS_MIN));
    expect(TOOL_DESCRIPTIONS.get_selection).toContain(String(SELECTION_PAGE));
  });
});
