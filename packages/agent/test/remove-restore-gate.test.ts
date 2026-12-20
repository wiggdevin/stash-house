import { agentPlaceItem, createCanvasDoc, listItemNodes, LOCAL, removeNodesAutonomously, restoreRemovedNodes, type LayerSourceItem, type UpdateCheckOptions } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { callMcpTool, jsonRes, makeTestCtx, NOW } from "./helpers";

// A recorded removal is refused, with nothing written, recorded or charged, when the undo route could not put it back:
// its restore is checked through the same gate the route plans with (apps/web agent/undo canvas.ts canvasRestoreGate),
// so every library item a removed node shows must exist with the node's kind, and a cached cover must be the item's
// own cover under this workspace's media path (/w/<workspaceId> in Google mode, none in open mode).

const ME = "agent:chat";
const cover = (path: string) => ({ media: { root: "store", path }, width: 800, height: 600 });
const libraryItem = (id: string, kind = "image", coverPath: string | null = null) =>
  ({ id, kind, title: `Item ${id}`, summary: "", tags: [], cover: coverPath ? cover(coverPath) : null, provenance: { origin: "user", source: "upload" }, updatedAt: NOW });
type Library = Record<string, ReturnType<typeof libraryItem> | number>;

/** A run whose library answers from `library` (a number is an HTTP failure) and whose undo record is accepted. */
function run(doc: Y.Doc, library: Library, opts: { mode?: "open" | "google"; workspaceId?: string } = {}) {
  const records: any[] = [], reads: string[] = [];
  const api: ToolContext["api"] = async (path, init) => {
    const read = (init?.method ?? "GET") === "GET" ? /^\/items\/([^/?]+)$/.exec(path) : null;
    if (read) {
      const id = decodeURIComponent(read[1]!), got = library[id];
      reads.push(id);
      if (typeof got === "number") return jsonRes(got, { error: "the library is busy" });
      return got ? jsonRes(200, { item: got }) : jsonRes(404, { error: "unknown item" });
    }
    if (path === "/agent/undo") {
      const body = JSON.parse(String(init?.body));
      records.push(body.record);
      return jsonRes(200, { ok: true, recorded: true, runId: "r", canvasId: "main", changeId: records.length, pending: 1 });
    }
    return jsonRes(404, { error: "not found" });
  };
  const { ctx } = makeTestCtx({ canvas: doc, api, ...(opts.mode ? { mode: opts.mode } : {}) });
  if (opts.workspaceId) ctx.workspaceId = opts.workspaceId;
  return { ctx, records, reads };
}
/** The undo route's gate for this library and workspace: what restoring the record has to pass. */
const routeGate = (library: Library, prefix: string): UpdateCheckOptions => ({
  resolveItem: (id) => { const got = library[id]; return got && typeof got !== "number" ? (got as unknown as LayerSourceItem) : null; },
  mediaPathPrefix: prefix,
});
const card = (doc: Y.Doc, itemId: string, coverUrl: string | null = null, x = 0) =>
  agentPlaceItem(doc, { itemId, itemKind: "image", x, y: 0, ...(coverUrl ? { cache: { title: "Card", cover: coverUrl, width: 800, height: 600 } } : {}) }, ME);

/** Removes `ids` and expects a refusal that changed, recorded and charged nothing. */
async function expectRefused(ctx: ToolContext, doc: Y.Doc, records: unknown[], ids: string[], message: RegExp) {
  const before = Y.encodeStateVector(doc), nodes = listItemNodes(doc);
  // through the MCP server in open mode; a Google-mode server serves only the tools its run names, so the handler is
  // called straight there
  if (ctx.config.mode === "open") {
    const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: ids });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(message);
  } else {
    await expect(H.remove_nodes(ctx, { nodeIds: ids })).rejects.toThrow(message);
  }
  expect(records).toEqual([]);
  expect(ctx.budget.removals).toBe(0);
  expect(Y.encodeStateVector(doc)).toEqual(before);
  expect(listItemNodes(doc)).toEqual(nodes);
}

describe("remove_nodes checks its undo against the library before it removes anything", () => {
  it("refuses a generated placeholder whose item is not made yet, and an orphaned card whose item is gone", async () => {
    for (const itemId of ["gen-pending", "deleted-item"]) {
      const doc = createCanvasDoc();
      const node = card(doc, itemId);
      const { ctx, records, reads } = run(doc, {});
      await expectRefused(ctx, doc, records, [node],
        /^nothing was removed: the removal could not be undone \(rejected [^:]+: item not found or wrong kind; a node whose library item is gone or not made yet \(a generation still running\) cannot be put back, so it is left in place\)$/);
      expect(reads).toEqual([itemId]);
    }
  });

  it("refuses a node whose library item now has another kind", async () => {
    const doc = createCanvasDoc();
    const node = card(doc, "now-video");
    const { ctx, records } = run(doc, { "now-video": libraryItem("now-video", "video") });
    await expectRefused(ctx, doc, records, [node], /item not found or wrong kind/);
  });

  it("refuses the whole call when one of several nodes could not be put back, and removes nothing", async () => {
    const doc = createCanvasDoc();
    const good = card(doc, "kept", null, 0), orphan = card(doc, "gone", null, 600);
    const { ctx, records, reads } = run(doc, { kept: libraryItem("kept") });
    await expectRefused(ctx, doc, records, [good, orphan], /item not found or wrong kind/);
    expect([...reads].sort()).toEqual(["gone", "kept"]);
  });

  it("refuses when the library cannot be read, rather than record a removal it could not check", async () => {
    const doc = createCanvasDoc();
    const node = card(doc, "busy");
    const { ctx, records } = run(doc, { busy: 503 });
    await expectRefused(ctx, doc, records, [node], /^nothing was removed: the removal's undo could not be checked \(item busy could not be read: HTTP 503\); try again$/);
  });

  it.each([
    ["open", undefined, "/media/store/u/card.png", ""],
    ["google", "demo", "/w/demo/media/store/u/card.png", "/w/demo"],
  ] as const)("in %s mode removes a card whose cover is under this workspace's media path, and its record restores through the route's gate", async (mode, workspaceId, coverUrl, prefix) => {
    const doc = createCanvasDoc();
    const node = card(doc, "cov", coverUrl);
    const library: Library = { cov: libraryItem("cov", "image", "u/card.png") };
    const { ctx, records } = run(doc, library, { mode, ...(workspaceId ? { workspaceId } : {}) });
    expect(await H.remove_nodes(ctx, { nodeIds: [node] })).toMatchObject({ removed: [node], undoRecorded: true });
    expect(listItemNodes(doc)).toEqual([]);
    expect(records).toHaveLength(1);
    const inverse = JSON.parse(JSON.stringify(records[0].inverse));
    expect(restoreRemovedNodes(doc, inverse, LOCAL, { gate: routeGate(library, prefix) }).status).toBe("restored");
    expect(listItemNodes(doc).map((n) => [n.id, n.cache.cover])).toEqual([[node, coverUrl]]);
  });

  it.each([
    ["open", undefined, "/w/other/media/store/u/card.png"],
    ["google", "demo", "/media/store/u/card.png"],
    ["google", "demo", "/w/other/media/store/u/card.png"],
  ] as const)("in %s mode refuses a card whose cover is not this workspace's copy of its item's cover (%s, %s)", async (mode, workspaceId, coverUrl) => {
    const doc = createCanvasDoc();
    const node = card(doc, "cov", coverUrl);
    const { ctx, records } = run(doc, { cov: libraryItem("cov", "image", "u/card.png") }, { mode, ...(workspaceId ? { workspaceId } : {}) });
    await expectRefused(ctx, doc, records, [node], /cover does not belong to item/);
  });

  it.each([
    ["open", undefined],
    ["google", "demo"],
  ] as const)("in %s mode refuses a card with a legacy body before any library read: the agent cannot check that the body is registered, and the undo route puts it back only when it is", async (mode, workspaceId) => {
    const doc = createCanvasDoc();
    const node = card(doc, "legacy");
    // a legacy body, as older canvases hold them (packages/doc names the field subdocGuid)
    doc.transact(() => (doc.getMap("artboards").get(node) as Y.Map<unknown>).set("subdocGuid", "abcdef12"), LOCAL);
    const library: Library = { legacy: libraryItem("legacy") };

    // what the removal would leave to its undo: the route's gate restores it only for a registered body
    const copy = createCanvasDoc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const out = removeNodesAutonomously(copy, [node], ME, { ownerAutonomy: false });
    expect(out.removed).toEqual([node]);
    const inverse = JSON.parse(JSON.stringify(out.inverse));
    const routeWith = (registered: boolean) => ({ ...routeGate(library, workspaceId ? `/w/${workspaceId}` : ""), subdocExists: () => registered });
    const unregistered = createCanvasDoc();
    Y.applyUpdate(unregistered, Y.encodeStateAsUpdate(copy));
    expect(restoreRemovedNodes(unregistered, inverse, LOCAL, { gate: routeWith(false) }).status).toBe("refused");
    expect(restoreRemovedNodes(copy, inverse, LOCAL, { gate: routeWith(true) }).status).toBe("restored");

    const { ctx, records, reads } = run(doc, library, { mode, ...(workspaceId ? { workspaceId } : {}) });
    await expectRefused(ctx, doc, records, [node],
      /^nothing was removed: the removal could not be undone \(rejected [^:]+: subdocument not registered; a node with a legacy body is put back only when its body is registered for this canvas, which this agent cannot check, so it is left in place\)$/);
    expect(reads).toEqual([]);
  });
});
