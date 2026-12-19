import { createCanvasDoc, listItemNodes } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, makeTestCtx, NOW, parseUntrusted } from "./helpers";

const result = {
  id: "rr_0123456789abcdef",
  title: "Poster",
  url: "https://example.com/poster.png",
  source: "awwwards",
  savable: true,
  provenance: { source: "awwwards", query: "swiss poster", pageUrl: "https://example.com/", retrievedAt: NOW, alsoFoundIn: ["web"] },
};
const savedItem = {
  id: "web_1", kind: "image", title: "Poster", summary: "", tags: [],
  cover: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
  payload: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
  provenance: { origin: "user", source: "web" }, updatedAt: NOW,
};

describe("research source choice and provenance", () => {
  it("research_web forwards the chosen sources and returns results unchanged", async () => {
    const { ctx, calls } = makeTestCtx({ routes: { "POST /agent/research": () => [200, { results: [result], warnings: [] }] } });
    const out = parseUntrusted(await H.research_web(ctx, { query: "swiss poster", sources: ["awwwards", "21st"], limit: 8 }));
    expect(calls.at(-1)!.body).toEqual({ action: "search", query: "swiss poster", sources: ["awwwards", "21st"], limit: 8 });
    expect(out.results).toEqual([result]);

    await H.research_web(ctx, { query: "swiss poster" });
    expect(calls.at(-1)!.body).toEqual({ action: "search", query: "swiss poster" });

    // the tool schema accepts canonical ids only, 1 to 5, no repeats
    for (const sources of [["myspace"], [], ["web", "web"], ["url", "web", "inspo", "awwwards", "21st", "web"]]) {
      const bad = await callMcpTool(ctx, "research_web", { query: "x", sources });
      expect(bad.isError).toBe(true);
    }
    const n = calls.length;
    expect((await callMcpTool(ctx, "research_web", { query: "x", sources: ["url", "web", "inspo", "awwwards", "21st"] })).isError).toBe(false);
    expect(calls.length).toBe(n + 1);
  });

  it("save_web_asset forwards resultId and provenance, and a repeat save lands on the canvas once", async () => {
    const doc = createCanvasDoc();
    let deduplicated = false;
    const { ctx, calls } = makeTestCtx({
      canvas: doc,
      routes: {
        "POST /agent/research": () => {
          const out = [deduplicated ? 200 : 201, { item: savedItem, deduplicated, provenance: { ...result.provenance, verified: true } }] as [number, unknown];
          deduplicated = true;
          return out;
        },
      },
    });
    const input = { url: result.url, resultId: result.id, provenance: { source: "awwwards" as const, query: "swiss poster", pageUrl: "https://example.com/", retrievedAt: NOW }, placeOnCanvas: true };
    const first = parseUntrusted(await H.save_web_asset(ctx, input));
    expect(calls.at(-1)!.body).toEqual({ action: "save", url: result.url, resultId: result.id, provenance: input.provenance });
    expect(first.provenance).toMatchObject({ source: "awwwards", verified: true });
    expect(first.placed).toEqual({ canvasId: "main", nodeId: expect.any(String) });

    const second = parseUntrusted(await H.save_web_asset(ctx, input));
    expect(second.deduplicated).toBe(true);
    expect(second.placed).toEqual({ canvasId: "main", nodeId: first.placed.nodeId, alreadyPlaced: true });
    expect(listItemNodes(doc)).toHaveLength(1);

    // query and pageUrl may be null in provenance carried from a result
    const viaMcp = await callMcpTool(ctx, "save_web_asset", { url: result.url, provenance: { source: "url", query: null, pageUrl: null } });
    expect(viaMcp.isError).toBe(false);
    expect(calls.at(-1)!.body.provenance).toEqual({ source: "url", query: null, pageUrl: null });
    expect((await callMcpTool(ctx, "save_web_asset", { url: result.url, resultId: "rr_nothex" })).isError).toBe(true);
  });

  it("a repeat save that finds its card already placed succeeds only once the sync server confirms the canvas", async () => {
    const doc = createCanvasDoc();
    let fail = true, flushes = 0;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: { "POST /agent/research": () => [200, { item: savedItem, deduplicated: true }] },
      flush: async () => { flushes++; if (fail) throw new Error("the sync server did not confirm the write"); },
    });
    const input = { url: result.url, placeOnCanvas: true };
    await expect(H.save_web_asset(ctx, input)).rejects.toThrow(/^save_web_asset on canvas main: the sync server has not confirmed the canvas/);
    expect(listItemNodes(doc)).toHaveLength(1);
    await expect(H.save_web_asset(ctx, input)).rejects.toThrow(/has not confirmed the canvas/);
    expect(flushes).toBe(2);
    fail = false;
    expect(parseUntrusted(await H.save_web_asset(ctx, input)).placed).toMatchObject({ alreadyPlaced: true });
    expect(flushes).toBe(3);
    expect(listItemNodes(doc)).toHaveLength(1);
  });
});
