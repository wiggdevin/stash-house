import { createCanvasDoc, listItemNodes, updateProblem } from "@stash/doc";
import { AGENT_TOOL_INPUTS, PlaceAssetsInputSchema, PlaceAssetsResultSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { TOOL_HANDLERS as H } from "../src/tools";
import { makeTestCtx, NOW, type RouteFn } from "./helpers";

// Every parentId a placement call supplies is checked, an empty one too: only an absent or null parentId means "no
// parent". An empty parentId is refused for that item alone, and the update the good items make stays valid.

const item = (id: string) => ({
  id,
  kind: "image",
  title: `Item ${id}`,
  summary: "Sample",
  tags: ["ui"],
  cover: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  payload: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  provenance: { origin: "user", source: "upload" },
  updatedAt: NOW,
  canvas: { parts: ["assets[0]"] },
});
const found = (id: string): RouteFn => () => [200, { item: item(id) }];

describe("a supplied parentId is checked whatever its value", () => {
  it("place_assets fails only the item with an empty parentId and places the other in an update the canvas accepts", async () => {
    const doc = createCanvasDoc();
    const before = createCanvasDoc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    const { ctx } = makeTestCtx({ canvas: doc, routes: { "GET /items/a": found("a"), "GET /items/b": found("b") } });
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    // the batch passes the input schema: the empty parentId reaches the handler
    const input = PlaceAssetsInputSchema.parse({ operationId: "op-empty-parent", items: [{ itemId: "a" }, { itemId: "b", parentId: "" }] });
    const res = PlaceAssetsResultSchema.parse(await H.place_assets(ctx, input));

    expect(res.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["placed", "parent_not_found"]);
    expect(res.outcomes[1]).toMatchObject({ retryable: false });
    expect(res.counts).toEqual({ requested: 2, placed: 1, alreadyPlaced: 0, failed: 1 });
    expect(res.retry).toBeUndefined();
    const nodes = listItemNodes(doc);
    expect(nodes.map((n) => n.itemId)).toEqual(["a"]);
    expect(nodes[0]!.parentId).toBeNull();
    expect(nodes.some((n) => n.parentId === "")).toBe(false);
    // the sync server runs this same check on the update: it must not refuse the good item's placement
    expect(updates.length).toBeGreaterThan(0);
    expect(updateProblem(before, Y.mergeUpdates(updates))).toBeNull();
  });

  it("place_assets with only an empty-parent item fails the call with that item's outcome and writes nothing", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: { "GET /items/b": found("b") } });
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    await expect(H.place_assets(ctx, { operationId: "op-empty-only", items: [{ itemId: "b", parentId: "" }] })).rejects.toThrow(/placed nothing.*"code":"parent_not_found"/);
    expect(listItemNodes(doc)).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("place_item refuses an empty parentId and writes nothing, and still places with no parent when none is given", async () => {
    expect(AGENT_TOOL_INPUTS.place_item.safeParse({ itemId: "b", parentId: "" }).success).toBe(true);
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: { "GET /items/a": found("a"), "GET /items/b": found("b") } });
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    await expect(H.place_item(ctx, { itemId: "b", parentId: "" })).rejects.toThrow(/parent {2}not found|section {2}not found/);
    expect(listItemNodes(doc)).toEqual([]);
    expect(updates).toEqual([]);

    const placed = (await H.place_item(ctx, { itemId: "a", parentId: null })) as { nodeId: string };
    expect(listItemNodes(doc).map((n) => [n.id, n.parentId])).toEqual([[placed.nodeId, null]]);
  });
});
