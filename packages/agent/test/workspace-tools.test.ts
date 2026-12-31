import {
  addText, createCanvasDoc, createFrame, explode, get, getFrame, getLivePanel, groupNodes, listGroups, listItemNodes,
  listLivePanels, LOCAL, pinWidgetPanel, placeGenerationPlaceholder, placeItem, setGenerationStatus, setLocked,
} from "@stash/doc";
import { DEFAULT_CANVAS_TOOLS, FRAME_CHILDREN_MAX, WORKSPACE_AGENT_TOOLS, WORKSPACE_CANVAS_WRITE_TOOLS, type CanvasChromeConfig, type ComponentArtifact } from "@stash/schema";
import { describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/config";
import { call as makerCall } from "../src/maker/http";
import { toolsForScope } from "../src/mcp-main";
import { CanvasPeerManager, type CanvasHandle } from "../src/peer-manager";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS } from "../src/tools";
import { BASE_ENV, callMcpTool, makeTestCtx, NOW, parseUntrusted, UNDO_RECORD_ROUTES } from "./helpers";

const H = TOOL_HANDLERS;

function makeFakePeer(canvasId: string, doc = createCanvasDoc()): CanvasHandle & { flushed: number; closed: boolean } {
  const handle = {
    canvasId,
    doc,
    workspaceId: "personal",
    flushed: 0,
    closed: false,
    live: () => !handle.closed,
    ready: async () => {
      if (handle.closed) throw new Error("closed");
    },
    flush: async () => {
      handle.flushed++;
    },
    close: () => {
      handle.closed = true;
    },
  };
  return handle;
}

const sampleItem = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "image",
  title: `Item ${id}`,
  summary: "Sample",
  tags: ["ui"],
  colors: ["#112233"],
  cover: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  payload: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  provenance: { origin: "user", source: "upload" },
  updatedAt: NOW,
  canvas: { parts: ["assets[0]"] },
  ...extra,
});

describe("Stage 2 Lane 2A: config, error cap, CanvasPeerManager, autonomy & upgraded tools", () => {
  it("registers all 43 workspace tools with handlers, descriptions, and proper scope filtering", () => {
    expect(WORKSPACE_AGENT_TOOLS).toHaveLength(43);
    for (const name of WORKSPACE_AGENT_TOOLS) {
      expect(typeof H[name]).toBe("function");
      expect(typeof TOOL_DESCRIPTIONS[name]).toBe("string");
      expect(TOOL_DESCRIPTIONS[name].length).toBeGreaterThan(10);
    }
    const lib = toolsForScope({ type: "library" });
    for (const t of WORKSPACE_CANVAS_WRITE_TOOLS) expect(lib).not.toContain(t);
    for (const crossCanvas of ["get_canvas", "list_canvases", "create_canvas", "rename_canvas", "delete_canvas", "place_assets", "manage_picks", "ui_command", "research_web", "save_web_asset", "manage_chrome", "list_components", "get_component", "create_component", "update_component", "video_to_component", "undo_run"]) {
      expect(lib).toContain(crossCanvas);
    }
  });

  it("preserves structured HTTP errors up to 2000 chars in both maker/http and tools.ts", async () => {
    const longErr = "E".repeat(1200);
    const { ctx } = makeTestCtx({
      routes: {
        "GET /items/bad": () => [400, { error: longErr }],
        "GET /boards": () => [400, { error: longErr }],
      },
    });
    await expect(makerCall(ctx, "/items/bad")).rejects.toThrow(longErr);
    await expect(H.list_boards(ctx, {})).rejects.toThrow(longErr);
  });

  it("reads STASH_AGENT_OWNER_AUTONOMY and keeps outside agents strictly restricted", async () => {
    expect(readConfig(BASE_ENV).ownerAutonomy).toBe(false);
    expect(readConfig({ ...BASE_ENV, STASH_AGENT_OWNER_AUTONOMY: "1" }).ownerAutonomy).toBe(true);
    expect(readConfig({ ...BASE_ENV, STASH_AGENT_OWNER_AUTONOMY: "1", STASH_AGENT_OUTSIDE: "1" }).ownerAutonomy).toBe(false);

    const doc = createCanvasDoc();
    const humanA = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
    const humanLocked = placeItem(doc, { itemId: "b", itemKind: "image", x: 400, y: 0 }, LOCAL);
    setLocked(doc, [humanLocked], true, LOCAL);

    // Outside agent cannot edit or remove human nodes even if ownerAutonomy is true
    const outsideCtx = makeTestCtx({ canvas: doc, ownerAutonomy: true, outsideAgent: true }).ctx;
    await expect(H.move_nodes(outsideCtx, { nodeIds: [humanA], dx: 10, dy: 0 })).rejects.toThrow(/not made by this agent/);
    const outRem = await H.remove_nodes(outsideCtx, { nodeIds: [humanA] }) as { removed: string[]; refused: string[] };
    expect(outRem.removed).toEqual([]);
    expect(outRem.refused).toEqual([humanA]);

    // Owner-autonomous chat agent can edit and remove unlocked human nodes, while locked nodes remain refused
    // the removal's undo is checked against the library item of the node it removes
    const libraryA = { "GET /items/a": () => [200, { item: { id: "a", kind: "image", title: "A", cover: null } }] as [number, unknown] };
    const autoCtx = makeTestCtx({ canvas: doc, ownerAutonomy: true, routes: { ...UNDO_RECORD_ROUTES, ...libraryA } }).ctx;
    await H.move_nodes(autoCtx, { nodeIds: [humanA], dx: 50, dy: 25 });
    expect(get<{ left: number }>(doc, "artboards", humanA)?.left).toBe(50);

    const rem = await H.remove_nodes(autoCtx, { nodeIds: [humanA, humanLocked] }) as {
      removed: string[]; refused: string[]; snapshotCount: number; snapshotIds: string[];
    };
    expect(rem.removed).toEqual([humanA]);
    expect(rem.refused).toEqual([humanLocked]);
    expect(rem.snapshotCount).toBe(1);
    expect(rem.snapshotIds).toEqual([humanA]);
  });

  it("decouples paid generation from ownerAutonomy alone and blocks outside agents", async () => {
    const routes = {
      "POST /generate/estimate": () => [200, {
        estimate: {
          allowed: true, provider: "fal", model: "flux", credits: 2, spentToday: 0, dailyCap: 20,
          approvalKey: "k_1", aspect: "1:1", sourceCount: 0,
        },
      }] as [number, unknown],
      "POST /generate": () => [200, {
        job: { id: "g_" + "a".repeat(32), status: "queued", mode: "generate", provider: "fal", model: "flux", credits: 2, itemId: null, nodeId: null, errorCode: null },
      }] as [number, unknown],
    };

    // ownerAutonomy alone MUST NOT unlock paid generation when allowGeneration is false
    const autoNoGen = makeTestCtx({ allowGeneration: false, ownerAutonomy: true, routes }).ctx;
    await expect(H.generate_image(autoNoGen, { prompt: "sunset" })).rejects.toThrow(/cannot start a generation/);
    await expect(H.remix_image(autoNoGen, { prompt: "sunset", sources: [{ itemId: "i1" }] })).rejects.toThrow(/cannot start a generation/);

    const nonAuto = makeTestCtx({ allowGeneration: true, ownerAutonomy: false, routes }).ctx;
    await expect(H.generate_image(nonAuto, { prompt: "sunset" })).rejects.toThrow(/paid run needs/);

    const outside = makeTestCtx({ allowGeneration: true, ownerAutonomy: true, outsideAgent: true, routes }).ctx;
    await expect(H.generate_image(outside, { prompt: "sunset" })).rejects.toThrow(/paid run needs/);

    const auto = makeTestCtx({ allowGeneration: true, ownerAutonomy: true, routes });
    const res = await H.generate_image(auto.ctx, { prompt: "sunset" }) as { job: { id: string; provider: string } };
    expect(res.job.provider).toBe("fal");
    expect(auto.calls.some((c) => c.method === "POST" && c.path === "/generate")).toBe(true);
  });

  it("forwards rich filter query params in search_library and includes live-panel nodes in get_canvas", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "GET /items": () => [200, { items: [], pageInfo: { total: 0, nextCursor: null }, match: "all", terms: [] }],
      },
    });
    await H.search_library(ctx, {
      q: "brutalist",
      type: "ui",
      kinds: ["image", "video"],
      sources: ["are.na"],
      colors: ["#FF5500", "00AAFF"],
      tab: "my-tab",
      sort: "newest",
      match: "any",
    });
    const url = new URL("http://test" + calls[0]!.path);
    expect(url.searchParams.get("type")).toBe("ui");
    expect(url.searchParams.get("kinds")).toBe("image,video");
    expect(url.searchParams.get("sources")).toBe("are.na");
    expect(url.searchParams.get("colors")).toBe("FF5500,00AAFF");
    expect(url.searchParams.get("tab")).toBe("my-tab");
    expect(url.searchParams.get("sort")).toBe("newest");
    expect(url.searchParams.get("match")).toBe("any");

    const doc = createCanvasDoc();
    const pid = pinWidgetPanel(doc, { title: "Color Lab", artifactId: "comp_1", props: { mode: "hsl" }, x: 100, y: 200 }, "agent:chat");
    const canvasOut = parseUntrusted(await H.get_canvas(makeTestCtx({ canvas: doc }).ctx, {}));
    expect(canvasOut.panels).toHaveLength(1);
    expect(canvasOut.panels[0]).toMatchObject({ id: pid, type: "live-panel", title: "Color Lab", artifactId: "comp_1", mine: true });
  });

  it("CanvasPeerManager lazily opens, caches, deduplicates, runs withCanvas, and closes peers cleanly", async () => {
    const opened: Record<string, ReturnType<typeof makeFakePeer>> = {};
    const openSpy = vi.fn(async (id: string) => {
      await new Promise((r) => setTimeout(r, 10));
      const p = makeFakePeer(id);
      opened[id] = p;
      return p;
    });
    const cfg = readConfig(BASE_ENV);
    const mgr = new CanvasPeerManager({
      config: cfg,
      api: async () => new Response("{}", { status: 200 }),
      openPeer: openSpy,
    });

    // Deduplicates concurrent opens for same canvasId
    const [a, b] = await Promise.all([mgr.open("board-a"), mgr.open("board-a")]);
    expect(a).toBe(b);
    expect(openSpy).toHaveBeenCalledTimes(1);

    await mgr.withCanvas("board-b", ({ canvasId, doc, flush }) => {
      placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "agent:chat");
      expect(canvasId).toBe("board-b");
      return flush();
    });
    expect(opened["board-b"]!.flushed).toBe(1);
    expect(mgr.openCanvasIds().sort()).toEqual(["board-a", "board-b"]);

    await mgr.closeCanvas("board-a");
    expect(opened["board-a"]!.closed).toBe(true);
    expect(mgr.has("board-a")).toBe(false);

    await mgr.closeAll();
    expect(opened["board-b"]!.closed).toBe(true);
    await expect(mgr.open("board-c")).rejects.toThrow(/closed/);
  });
});

describe("All 42 Workspace Agent Tools", () => {
  it("handles all 7 board tools including safe merge defaults and preview", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /boards": (c) => [201, { board: { id: "b1", ...c.body } }],
        "PATCH /boards/b1": (c) => [200, { board: { id: "b1", ...c.body } }],
        "DELETE /boards/b1": () => [200, { deleted: "b1", boardIds: ["b1"], removedSaves: 2 }],
        "POST /boards/b2/merge": (c) => [200, {
          preview: c.path.includes("preview=1"),
          impact: {
            targetId: "b2",
            moved: 3,
            duplicates: 0,
            deletedBoards: c.body.deleteSources ? c.body.sourceIds : [],
            totalAfter: 5,
          },
        }],
        "POST /boards/b2/duplicate": (c) => [201, { preview: false, impact: { sourceId: "b2", title: c.body.title ?? "Copy", items: 5 }, board: { id: "b3", title: c.body.title ?? "Copy" } }],
        "PUT /boards/b2/prefs": (c) => [200, { prefs: { boardId: "b2", sort: c.body.sort, seed: c.body.seed ?? 0 } }],
        "POST /boards/reorder": () => [200, { ok: true }],
      },
    });

    expect(parseUntrusted(await H.create_board(ctx, { title: "Mood", description: "Refs", isPrivate: true })).board.id).toBe("b1");
    expect(parseUntrusted(await H.update_board(ctx, { boardId: "b1", title: "Mood 2", parentId: null, ord: 4 })).board.ord).toBe(4);
    expect(await H.delete_board(ctx, { boardId: "b1" })).toMatchObject({ deleted: "b1" });
    // Default merge keeps sources (deleteSources: false) and supports preview=1
    const previewMerge = await H.merge_boards(ctx, { targetId: "b2", sourceIds: ["b1"], preview: true });
    expect(previewMerge).toMatchObject({ preview: true, impact: { moved: 3, deletedBoards: [] } });
    expect(await H.merge_boards(ctx, { targetId: "b2", sourceIds: ["b1"], deleteSources: true })).toMatchObject({ preview: false, impact: { moved: 3, deletedBoards: ["b1"] } });
    expect(parseUntrusted(await H.duplicate_board(ctx, { boardId: "b2", title: "Mood Clone" })).board.id).toBe("b3");
    expect(await H.set_board_prefs(ctx, { boardId: "b2", sort: "random", seed: 42 })).toMatchObject({ prefs: { sort: "random", seed: 42 } });
    expect(await H.reorder_boards(ctx, { boardIds: ["b3", "b2"] })).toMatchObject({ ok: true, boardIds: ["b3", "b2"] });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /boards", "PATCH /boards/b1", "DELETE /boards/b1", "POST /boards/b2/merge?preview=1", "POST /boards/b2/merge",
      "POST /boards/b2/duplicate", "PUT /boards/b2/prefs", "POST /boards/reorder",
    ]);
    expect(calls[3]!.body).toEqual({ sourceIds: ["b1"], deleteSources: false });
    expect(calls[4]!.body).toEqual({ sourceIds: ["b1"], deleteSources: true });
  });

  it("handles all 7 saves & library tools including crop_item dimension resolution", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /saves": () => [201, { saves: [{ id: "s1", boardId: "b1", itemId: "i1" }], created: true }],
        "GET /saves": () => [200, { saves: [{ id: "s1", boardId: "b1", itemId: "i1", part: null }] }],
        "DELETE /saves": () => [200, { removed: 1 }],
        "POST /saves/batch": () => [200, { changed: 1, existing: 0 }],
        "PATCH /saves/s1": () => [200, { save: { id: "s1", position: "a1" } }],
        "POST /items": (c) => [201, { item: { id: "i_new", ...c.body }, saves: [] }],
        "GET /items/i1": () => [200, { item: sampleItem("i1") }],
        "PATCH /items/i1": (c) => [200, { item: { ...sampleItem("i1"), ...c.body } }],
        "DELETE /items/i1": () => [200, { deleted: "i1", removedSaves: 1 }],
        "POST /items/i1/crop": (c) => [201, { item: { id: "i_crop", kind: "image", title: "Crop", payload: { width: c.body.width, height: c.body.height } } }],
        "PUT /favorites/i1": () => [200, { itemId: "i1", favorite: true }],
        "DELETE /favorites/i1": () => [200, { itemId: "i1", favorite: false }],
        "GET /pills": () => [200, { pills: [{ id: "p1", label: "Favs" }] }],
        "POST /pills": (c) => [201, { pill: { id: "p2", ...c.body } }],
        "PATCH /pills/p2": (c) => [200, { pill: { id: "p2", ...c.body } }],
        "DELETE /pills/p2": () => [200, { deleted: "p2" }],
      },
    });

    await H.manage_saves(ctx, { action: "add", boardId: "b1", itemIds: ["i1"] });
    await H.manage_saves(ctx, { action: "remove", boardId: "b1", itemIds: ["i1"] });
    await H.manage_saves(ctx, { action: "move", boardId: "b1", destinationId: "b2", saveIds: ["s1"] });
    await H.manage_saves(ctx, { action: "copy", boardId: "b1", destinationId: "b2", saveIds: ["s1"] });
    await H.manage_saves(ctx, { action: "reorder", saveId: "s1", before: "s0", after: null });

    expect(parseUntrusted(await H.create_item(ctx, { kind: "link", title: "Ref", payload: { url: "https://example.com" } })).item.id).toBe("i_new");
    expect(parseUntrusted(await H.update_item(ctx, { itemId: "i1", title: "Updated" })).item.title).toBe("Updated");
    expect(await H.delete_item(ctx, { itemId: "i1" })).toEqual({ deleted: "i1", removedSaves: 1 });

    // crop_item resolves sourceWidth, sourceHeight & sourceUpdatedAt from GET /items/i1
    const cropped = parseUntrusted(await H.crop_item(ctx, { itemId: "i1", x: 10, y: 20, width: 200, height: 150, boardId: "b1" }));
    expect(cropped.item.id).toBe("i_crop");
    const cropCall = calls.find((c) => c.path === "/items/i1/crop")!;
    expect(cropCall.body).toMatchObject({ x: 10, y: 20, width: 200, height: 150, sourceWidth: 800, sourceHeight: 600, sourceUpdatedAt: NOW, boardId: "b1" });

    expect(await H.set_favorite(ctx, { itemId: "i1", favorite: true })).toEqual({ itemId: "i1", favorite: true });
    expect(await H.set_favorite(ctx, { itemId: "i1", favorite: false })).toEqual({ itemId: "i1", favorite: false });

    expect(parseUntrusted(await H.manage_pills(ctx, { action: "list" })).pills).toHaveLength(1);
    expect(parseUntrusted(await H.manage_pills(ctx, { action: "create", label: "Warm", filter: { colors: ["#FF5500"] } })).pill.id).toBe("p2");
    expect(parseUntrusted(await H.manage_pills(ctx, { action: "update", pillId: "p2", hidden: true })).pill.hidden).toBe(true);
    expect(await H.manage_pills(ctx, { action: "delete", pillId: "p2" })).toEqual({ deleted: "p2" });
  });

  it("handles manage_picks (list, add, set_role, atomic PATCH reorder, remove, clear)", async () => {
    let picks: Array<{ canvasId: string; itemId: string; part: string | null; role: string | null; ord: number; createdAt: string }> = [];
    const { ctx, calls } = makeTestCtx({
      routes: {
        "GET /picks": () => [200, { picks }],
        "POST /picks": (c) => {
          picks.push({ canvasId: c.body.canvasId, itemId: c.body.itemId, part: c.body.part ?? null, role: c.body.role ?? null, ord: picks.length, createdAt: NOW });
          return [200, { picks: [...picks] }];
        },
        "PATCH /picks": (c) => {
          if (Array.isArray(c.body.items)) {
            const rank = new Map<string, number>(
              (c.body.items as Array<{ itemId: string; part?: string | null }>).map((it, idx) => [`${it.itemId}\u0000${it.part ?? ""}`, idx]),
            );
            picks = [...picks]
              .map((p) => ({ ...p, ord: rank.get(`${p.itemId}\u0000${p.part ?? ""}`) ?? p.ord + 1000 }))
              .sort((a, b) => a.ord - b.ord);
            return [200, { picks: [...picks] }];
          }
          picks = picks.map((p) => (p.itemId === c.body.itemId ? { ...p, role: c.body.role } : p));
          return [200, { picks: [...picks] }];
        },
        "DELETE /picks": (c) => {
          if (c.body.clear) picks = [];
          else picks = picks.filter((p) => p.itemId !== c.body.itemId);
          return [200, { picks: [...picks] }];
        },
      },
    });

    await H.manage_picks(ctx, { action: "add", itemId: "i1", role: "palette" });
    await H.manage_picks(ctx, { action: "add", itemId: "i2", role: "layout" });
    await H.manage_picks(ctx, { action: "set_role", itemId: "i2", role: "motion" });
    const beforeReorderCalls = calls.length;
    const reordered = parseUntrusted(await H.manage_picks(ctx, { action: "reorder", items: [{ itemId: "i2" }, { itemId: "i1" }] }));
    expect(reordered.picks.map((p: { itemId: string; role: string }) => [p.itemId, p.role])).toEqual([["i2", "motion"], ["i1", "palette"]]);
    expect(calls.slice(beforeReorderCalls)).toEqual([
      { method: "PATCH", path: "/picks", body: { canvasId: "main", items: [{ itemId: "i2" }, { itemId: "i1" }] } },
    ]);
    expect(parseUntrusted(await H.manage_picks(ctx, { action: "remove", itemId: "i1" })).picks).toHaveLength(1);
    expect(parseUntrusted(await H.manage_picks(ctx, { action: "list" })).picks).toHaveLength(1);
    expect(parseUntrusted(await H.manage_picks(ctx, { action: "clear" })).picks).toHaveLength(0);
  });

  it("handles canvases & cross-canvas place_assets from library scope via CanvasPeerManager", async () => {
    const targetPeer = makeFakePeer("c_target");
    const mgr = new CanvasPeerManager({
      config: readConfig(BASE_ENV),
      api: async () => new Response("{}", { status: 200 }),
      openPeer: async (id) => (id === "c_target" ? targetPeer : makeFakePeer(id)),
    });

    const { ctx } = makeTestCtx({
      scope: { type: "library" },
      canvas: null,
      peerManager: mgr,
      routes: {
        "GET /canvases": () => [200, { canvases: [{ id: "main", title: "Main" }, { id: "c_target", title: "Target" }] }],
        "POST /canvases": (c) => [201, { id: c.body.id ?? "c_new" }],
        "PATCH /canvases/c_target": (c) => [200, { canvas: { id: "c_target", title: c.body.title } }],
        "DELETE /canvases/c_target": () => [200, { deleted: "c_target" }],
        "GET /items/i1": () => [200, { item: sampleItem("i1") }],
        "GET /items/i2": () => [200, { item: sampleItem("i2") }],
      },
    });

    expect(parseUntrusted(await H.list_canvases(ctx, {})).canvases).toHaveLength(2);
    expect(await H.create_canvas(ctx, { id: "c_new", title: "Fresh" })).toEqual({ canvasId: "c_new", title: "Fresh" });
    expect(parseUntrusted(await H.rename_canvas(ctx, { canvasId: "c_target", title: "Renamed" })).canvas.title).toBe("Renamed");

    // Place assets from library scope into c_target in grid layout inside a section
    const placed = await H.place_assets(ctx, {
      canvasId: "c_target",
      items: [{ itemId: "i1" }, { itemId: "i2" }],
      layout: "row",
      gap: 30,
      sectionName: "Moodboard",
    }) as { canvasId: string; nodeIds: string[]; sectionId: string };
    expect(placed.canvasId).toBe("c_target");
    expect(placed.nodeIds).toHaveLength(2);
    expect(placed.sectionId).toBeTruthy();
    expect(listItemNodes(targetPeer.doc)).toHaveLength(2);
    expect(listGroups(targetPeer.doc)).toHaveLength(1);
    expect(targetPeer.flushed).toBe(1);

    // Cross-canvas get_canvas readback from library scope via peerManager
    const readback = parseUntrusted(await H.get_canvas(ctx, { canvasId: "c_target" }));
    expect(readback.canvasId).toBe("c_target");
    expect(readback.nodes).toHaveLength(2);
    expect(readback.sections).toHaveLength(1);

    // Deleting canvas closes its cached peer
    expect(await H.delete_canvas(ctx, { canvasId: "c_target" })).toEqual({ deleted: "c_target" });
    expect(targetPeer.closed).toBe(true);
    expect(mgr.has("c_target")).toBe(false);
  });

  it("duplicate_nodes says which nodes it left out, and refuses when it copied none", async () => {
    const doc = createCanvasDoc(), { ctx } = makeTestCtx({ canvas: doc, ownerAutonomy: true });
    const ready = placeItem(doc, { itemId: "img1", itemKind: "image", x: 0, y: 0 }, "agent:chat");
    const busy = placeGenerationPlaceholder(doc, { itemId: "u_new", jobId: "job1", name: "New picture", x: 400, y: 0, width: 200, height: 200 }, "agent:chat");
    const why = expect.stringContaining("not on the canvas yet");
    expect(await H.duplicate_nodes(ctx, { nodeIds: [ready, busy] })).toMatchObject({ nodeIds: [expect.any(String)], skipped: [{ nodeId: busy, reason: why }] });
    let writes = 0;
    doc.on("update", () => writes++);
    await expect(H.duplicate_nodes(ctx, { nodeIds: [busy] })).rejects.toThrow(/not on the canvas yet.*Nothing was duplicated/);
    expect(writes).toBe(0);
    // every node left out is named, however many there are, and each reason once
    const more = Array.from({ length: 6 }, (_, i) => placeGenerationPlaceholder(doc, { itemId: `u_${i}`, jobId: `more${i}`, name: "New picture", x: 400, y: 300 * i, width: 200, height: 200 }, "agent:chat"));
    setGenerationStatus(doc, "more5", "failure", "internal", "agent:chat");
    const told = await H.duplicate_nodes(ctx, { nodeIds: more }).then(() => "", (e: Error) => e.message);
    for (const id of more) expect(told).toContain(id);
    expect([told.split("not on the canvas yet").length, told.split("could not be generated").length]).toEqual([2, 2]);
    // a group is copied without a member that is still generating: that is said too
    const group = groupNodes(doc, [ready, busy], "Pictures", "agent:chat");
    expect(await H.duplicate_nodes(ctx, { nodeIds: [group] })).toMatchObject({ nodeIds: [expect.any(String)], skipped: [{ nodeId: busy, reason: why }] });
    expect(await H.duplicate_nodes(ctx, { nodeIds: [ready] })).not.toHaveProperty("skipped");
  });

  it("duplicate_nodes says when a frame has no room for another layer", async () => {
    const doc = createCanvasDoc(), { ctx } = makeTestCtx({ canvas: doc, ownerAutonomy: true });
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "agent:chat");
    const layers = Array.from({ length: FRAME_CHILDREN_MAX - 1 }, () => addText(doc, { frameId: frame, text: "t", width: 10, height: 10 }, "agent:chat"));
    expect(await H.duplicate_nodes(ctx, { nodeIds: [layers[0]!, layers[1]!] })).toMatchObject({ nodeIds: [expect.any(String)], skipped: [{ nodeId: layers[1], reason: expect.stringContaining(`${FRAME_CHILDREN_MAX} layers`) }] });
    await expect(H.duplicate_nodes(ctx, { nodeIds: [layers[0]!] })).rejects.toThrow(/Nothing was duplicated/);
  });

  it("handles all 12 canvas-doc parity tools cleanly", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, ownerAutonomy: true });

    const n1 = placeItem(doc, { itemId: "kit1", itemKind: "design-kit", x: 0, y: 0, parts: ["palette", "assets[0]"] }, "agent:chat");
    const n2 = placeItem(doc, { itemId: "img2", itemKind: "image", x: 400, y: 0 }, "agent:chat");
    const sbFrame = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 900, y: 0, name: "Shot 1" }, "agent:chat");

    // 1. rename_node
    await H.rename_node(ctx, { nodeId: n2, name: "Hero Photo" });
    expect(get<{ name: string }>(doc, "artboards", n2)?.name).toBe("Hero Photo");

    // 2. duplicate_nodes
    const dup = await H.duplicate_nodes(ctx, { nodeIds: [n2], dx: 60, dy: 80 }) as { nodeIds: string[] };
    expect(dup.nodeIds).toHaveLength(1);
    expect(get<{ left: number; top: number }>(doc, "artboards", dup.nodeIds[0]!)).toMatchObject({ left: 460, top: 80 });

    // 3. set_node_lock (lock AND unlock!)
    await H.set_node_lock(ctx, { nodeIds: [n2], locked: true });
    expect(get<{ locked: boolean }>(doc, "artboards", n2)?.locked).toBe(true);
    await H.set_node_lock(ctx, { nodeIds: [n2], locked: false });
    expect(get<{ locked: boolean }>(doc, "artboards", n2)?.locked).toBe(false);

    // 4. set_node_visibility
    await H.set_node_visibility(ctx, { nodeIds: [n2], visible: false });
    expect(get<{ visible: boolean }>(doc, "artboards", n2)?.visible).toBe(false);
    await H.set_node_visibility(ctx, { nodeIds: [n2], visible: true });

    // 5. transform_node
    const tr = await H.transform_node(ctx, { nodeId: n2, left: 500, top: 120, width: 320, height: 240, scaleX: 1.5, scaleY: 1.5, angle: 15 }) as Record<string, unknown>;
    expect(tr).toMatchObject({ left: 500, top: 120, width: 320, height: 240, scaleX: 1.5, scaleY: 1.5, angle: 15 });

    // 6. set_item_display
    await H.set_item_display(ctx, { nodeId: n2, display: "sheet" });
    expect(get<{ display: string }>(doc, "artboards", n2)?.display).toBe("sheet");

    // 7. set_item_view (image allows viewCrop)
    await H.set_item_view(ctx, { nodeId: n2, view: { viewCrop: { x: 0, y: 0, w: 100, h: 100 } } });
    expect(get<{ viewCrop: { w: number } }>(doc, "artboards", n2)?.viewCrop).toEqual({ x: 0, y: 0, w: 100, h: 100 });

    // 8. detach_node (explode kit first, then detach palette part)
    const parts = explode(doc, n1, "agent:chat");
    const detached = await H.detach_node(ctx, { nodeId: parts[0]!, embedded: { palette: [{ hex: "#112233", name: "Ink", role: "primary", usage: null }] } }) as { copyId: string };
    expect(get<{ detachedFrom: string }>(doc, "artboards", detached.copyId)?.detachedFrom).toBe(n1);

    // 9. reorder_nodes
    await H.reorder_nodes(ctx, { nodeIds: [n2], where: "back" });
    expect(listItemNodes(doc)[0]!.id).toBe(n2);

    // 10. resize_frame_preset
    const resized = await H.resize_frame_preset(ctx, { frameId: sbFrame, presetId: "sb-square" }) as { presetId: string; width: number; height: number };
    expect(resized.presetId).toBe("sb-square");
    expect(getFrame(doc, sbFrame)?.width).toBe(resized.width);

    // 11. update_storyboard_shot
    const shot = await H.update_storyboard_shot(ctx, { frameId: sbFrame, shotCaption: "Opening wide", shotType: "wide", shotCamera: "push-in", shotDurationS: 4.5 }) as Record<string, unknown>;
    expect(shot).toMatchObject({ shotCaption: "Opening wide", shotType: "wide", shotCamera: "push-in", shotDurationS: 4.5 });

    // 12. manage_live_panel (pin, list, update_state, update_props, remove)
    const pinned = await H.manage_live_panel(ctx, { action: "pin", title: "Inspector", artifactId: "art_1", props: { count: 1 } }) as { panelId: string };
    expect(listLivePanels(doc)).toHaveLength(1);
    expect(parseUntrusted(await H.manage_live_panel(ctx, { action: "list" })).panels).toHaveLength(1);
    await H.manage_live_panel(ctx, { action: "update_state", panelId: pinned.panelId, state: { active: true } });
    expect(getLivePanel(doc, pinned.panelId)?.state).toMatchObject({ active: true });
    await H.manage_live_panel(ctx, { action: "update_props", panelId: pinned.panelId, props: { count: 2 } });
    expect(getLivePanel(doc, pinned.panelId)?.props).toMatchObject({ count: 2 });
    await H.manage_live_panel(ctx, { action: "remove", panelId: pinned.panelId });
    expect(listLivePanels(doc)).toHaveLength(0);
  });

  it("handles ui_command, research_web, save_web_asset, manage_chrome, components, video_to_component & undo_run", async () => {
    const doc = createCanvasDoc();
    let chromeConfig: CanvasChromeConfig | null = {
      version: 1,
      tools: [
        { id: "select", name: "Select", icon: "cursor", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "select" } },
        { id: "hand", name: "Hand", icon: "hand", placement: "rail", order: 1, builtIn: true, action: { kind: "builtin", ref: "hand" } },
      ],
    };
    const artifact: ComponentArtifact = {
      id: "art_42",
      title: "Spring Button",
      version: 1,
      runtime: "html",
      code: "<button>Click</button>",
      defaultProps: { label: "Go" },
      createdAt: NOW,
      updatedAt: NOW,
    };

    const { ctx, calls } = makeTestCtx({
      canvas: doc,
      routes: {
        "POST /agent/client-command": (c) => [200, { ok: true, commandId: "cmd_1", result: { echoed: c.body.command.type } }],
        "POST /agent/research": (c) =>
          c.body.action === "save"
            ? [200, { item: sampleItem("web_1", { title: c.body.title ?? "Saved Web" }), boardId: c.body.boardId, deduplicated: false }]
            : [200, { results: [{ title: "Inspo", url: "https://example.com", source: "web" }], warnings: [] }],
        "GET /chrome": () => [200, { config: chromeConfig }],
        "PUT /chrome": (c) => { chromeConfig = c.body.config; return [200, { config: chromeConfig }]; },
        "DELETE /chrome": () => { chromeConfig = null; return [200, { reset: true }]; },
        "GET /components": () => [200, { artifacts: [artifact] }],
        "GET /components/art_42": () => [200, { artifact }],
        "POST /components": () => [201, { artifact }],
        "PATCH /components/art_42": (c) => [200, { artifact: { ...artifact, ...c.body, version: 2 } }],
        "GET /items/v1": () => [200, { item: { id: "v1", kind: "video", title: "Clip", payload: { media: { root: "store", path: "u/v1.mp4" } } } }],
        "GET /items/v2": () => [200, { item: { id: "v2", kind: "motion", title: "Link only", payload: { media: null } } }],
        "GET /items/i1": () => [200, { item: { id: "i1", kind: "image", title: "Still" } }],
        "GET /agent/undo": () => [200, { receipts: [{ id: "rec_1", runId: "r_target", scope: "canvas:main", summary: "Moved 2 nodes", createdAt: NOW, undoneAt: null, changes: [] }] }],
        "POST /agent/undo": (c) => [200, { undone: true, summary: `Undid ${c.body.receiptId}` }],
      },
    });

    // ui_command
    const uiRes = parseUntrusted(await H.ui_command(ctx, { command: { type: "navigate", href: "/library" } }));
    expect(uiRes).toMatchObject({ ok: true, commandId: "cmd_1" });

    // research_web + save_web_asset with placeOnCanvas
    const searchRes = parseUntrusted(await H.research_web(ctx, { query: "swiss typography", limit: 5 }));
    expect(searchRes.results).toHaveLength(1);
    const savedWeb = parseUntrusted(await H.save_web_asset(ctx, { url: "https://example.com/img.png", title: "Poster", placeOnCanvas: true }));
    expect(savedWeb.placed.canvasId).toBe("main");
    expect(listItemNodes(doc)).toHaveLength(1);

    // manage_chrome (get, upsert_tool, reorder_tools, remove_tool, reset)
    expect(parseUntrusted(await H.manage_chrome(ctx, { action: "get" })).config.tools).toHaveLength(2);
    const upserted = parseUntrusted(await H.manage_chrome(ctx, {
      action: "upsert_tool",
      tool: { id: "custom-macro", name: "Align Grid", icon: "grid", placement: "rail", order: 2, action: { kind: "prompt", prompt: "Align selected nodes in a grid" } },
    }));
    expect(upserted.config.tools).toHaveLength(3);
    const reorderedChrome = parseUntrusted(await H.manage_chrome(ctx, { action: "reorder_tools", placement: "rail", order: ["custom-macro", "hand", "select"] }));
    expect(reorderedChrome.config.tools.map((t: { id: string }) => t.id)).toEqual(["custom-macro", "hand", "select"]);
    const removedChrome = parseUntrusted(await H.manage_chrome(ctx, { action: "remove_tool", toolId: "custom-macro" }));
    expect(removedChrome.config.tools).toHaveLength(2);
    expect(await H.manage_chrome(ctx, { action: "reset" })).toMatchObject({ reset: true });

    // list_components + get_component + create_component (with boardId) + update_component + video_to_component
    const listedComps = parseUntrusted(await H.list_components(ctx, { limit: 10 }));
    expect(listedComps.artifacts).toEqual([
      expect.objectContaining({ id: "art_42", title: "Spring Button", runtime: "html", version: 1 }),
    ]);
    expect(listedComps.artifacts[0].code).toBeUndefined();
    const gotComp = parseUntrusted(await H.get_component(ctx, { artifactId: "art_42" }));
    expect(gotComp.artifact.code).toBe("<button>Click</button>");
    const createdComp = parseUntrusted(await H.create_component(ctx, { title: "Spring Button", runtime: "html", code: "<button>Click</button>", boardId: "b1", pinToCanvas: true }));
    expect(createdComp.pinned.panelId).toBeTruthy();
    expect(calls.find((c) => c.method === "POST" && c.path === "/components")?.body.boardId).toBe("b1");
    const updatedComp = parseUntrusted(await H.update_component(ctx, { artifactId: "art_42", title: "Spring Button v2" }));
    expect(updatedComp.artifact.version).toBe(2);
    const vidComp = parseUntrusted(await H.video_to_component(ctx, { itemId: "v1" }));
    expect(vidComp).toMatchObject({ itemId: "v1", open: "/motion?item=v1", next: expect.stringContaining("Nothing was made") });
    await expect(H.video_to_component(ctx, { itemId: "i1" })).rejects.toThrow("is not a video");
    await expect(H.video_to_component(ctx, { itemId: "v2" })).rejects.toThrow("no video file");
    expect(listLivePanels(doc)).toHaveLength(1);

    // undo_run by receiptId and by direct runId query
    expect(parseUntrusted(await H.undo_run(ctx, { receiptId: "rec_direct" }))).toMatchObject({ undone: true, summary: "Undid rec_direct" });
    expect(parseUntrusted(await H.undo_run(ctx, { runId: "r_target" }))).toMatchObject({ undone: true, receiptId: "rec_1", runId: "r_target" });
    expect(calls.some((c) => c.method === "GET" && c.path === "/agent/undo?runId=r_target")).toBe(true);

    // Verify end-to-end MCP tool call registration for a new workspace tool
    const mcpRes = await callMcpTool(ctx, "ui_command", { command: { type: "close_modal" } });
    expect(mcpRes.isError).toBe(false);
    expect(calls.some((c) => c.path === "/agent/client-command" && c.body.command.type === "close_modal")).toBe(true);
  });

  it("returns all multi-part saves matching page items in get_board and guards ambiguous manage_saves removes", async () => {
    const boardSaves = [
      { id: "s1", boardId: "b_user", itemId: "kit1", part: null, order: "a0", note: null, savedAt: NOW },
      { id: "s2", boardId: "b_user", itemId: "kit1", part: "palette", order: "a1", note: null, savedAt: NOW },
      { id: "s3", boardId: "b_user", itemId: "img2", part: null, order: "a2", note: null, savedAt: NOW },
      { id: "s4", boardId: "b_user", itemId: "img_off_page", part: null, order: "a3", note: null, savedAt: NOW },
    ];
    const { ctx, calls } = makeTestCtx({
      routes: {
        "GET /boards/b_user": () => [200, { board: { id: "b_user", title: "User Board", description: null, origin: "user", itemCount: 4 } }],
        "GET /items": () => [200, { items: [sampleItem("kit1"), sampleItem("img2")], pageInfo: { total: 3, nextCursor: "opaque_next" } }],
        "GET /saves": () => [200, { saves: boardSaves }],
        "DELETE /saves": (c) => [200, { removed: (c.body.saveIds as string[]).length }],
      },
    });

    // Even with a cursor and limit=2, all 3 saves for page items [kit1, img2] are returned and off-page img_off_page is excluded
    const boardPage = parseUntrusted(await H.get_board(ctx, { boardId: "b_user", cursor: "1", limit: 2 }));
    expect(boardPage.saves).toEqual([
      { saveId: "s1", itemId: "kit1", part: null, ord: "a0", savedAt: NOW },
      { saveId: "s2", itemId: "kit1", part: "palette", ord: "a1", savedAt: NOW },
      { saveId: "s3", itemId: "img2", part: null, ord: "a2", savedAt: NOW },
    ]);

    // Ambiguous remove (kit1 has 2 saves, no saveIds and no part) refuses without calling DELETE
    await expect(H.manage_saves(ctx, { action: "remove", boardId: "b_user", itemIds: ["kit1"] }))
      .rejects.toThrow(/ambiguous remove[\s\S]*"saveId":"s1"[\s\S]*"saveId":"s2"/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    // Explicit part resolves ambiguity cleanly
    const remPalette = await H.manage_saves(ctx, { action: "remove", boardId: "b_user", itemIds: ["kit1"], part: "palette" });
    expect(remPalette).toMatchObject({ action: "remove", saveIds: ["s2"], removed: 1 });

    // Explicit part: null targets only whole-item save
    const remWhole = await H.manage_saves(ctx, { action: "remove", boardId: "b_user", itemIds: ["kit1"], part: null });
    expect(remWhole).toMatchObject({ action: "remove", saveIds: ["s1"], removed: 1 });
  });

  it("manage_chrome resolves library->default, supports canvasId/scope overrides, and falls back to default when unconfigured", async () => {
    const defaultCfg: CanvasChromeConfig = {
      version: 1,
      tools: [
        { id: "select", name: "Select", icon: "cursor", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "select" } },
      ],
    };
    const store = new Map<string, CanvasChromeConfig | null>([
      ["default", defaultCfg],
      ["canvas:c_fresh", null],
    ]);
    const { ctx, calls } = makeTestCtx({
      scope: { type: "library" },
      canvas: null,
      routes: {
        "GET /chrome": (c) => {
          const s = new URL("http://test" + c.path).searchParams.get("scope") ?? "default";
          return [200, { config: store.get(s) ?? null }];
        },
        "PUT /chrome": (c) => {
          store.set(c.body.scope, c.body.config);
          return [200, { config: c.body.config }];
        },
        "POST /agent/client-command": () => [200, { ok: true }],
      },
    });

    // From library scope with no scope/canvasId, targets "default" (never "library")
    const libGet = parseUntrusted(await H.manage_chrome(ctx, { action: "get" }));
    expect(libGet).toMatchObject({ scope: "default", effective: true });
    expect(libGet.config.tools).toHaveLength(1);

    // Targeting a canvas with no persisted override falls back to "default" before upserting
    const upserted = parseUntrusted(await H.manage_chrome(ctx, {
      action: "upsert_tool",
      canvasId: "c_fresh",
      tool: { id: "custom", name: "Grid", icon: "grid", placement: "rail", order: 1, action: { kind: "prompt", prompt: "Grid" } },
    }));
    expect(upserted).toMatchObject({ scope: "canvas:c_fresh", effective: true });
    expect(upserted.config.tools.map((t: { id: string }) => t.id)).toEqual(["select", "custom"]);
    expect(calls.some((c) => c.method === "GET" && c.path === "/chrome?scope=default")).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.body.scope === "canvas:c_fresh")).toBe(true);
  });

  it("collect_inspiration returns the collection, and a refusal or an odd answer is an error, not a result", async () => {
    let answer: [number, unknown] = [201, { id: "ic_0123456789abcdef", brief: "wine", sources: [], results: [{ index: 0, source: "Httpster", title: "Vine", pageUrl: "https://httpster.net/website/vine/", imageUrl: "https://httpster.net/a.webp" }] }];
    const { ctx, calls } = makeTestCtx({ routes: { "POST /inspiration": () => answer as never } });
    expect(parseUntrusted(await H.collect_inspiration(ctx, { brief: "wine" }))).toMatchObject({ href: "/inspiration/ic_0123456789abcdef", count: 1, results: [{ index: 0, title: "Vine" }] });
    expect(calls[0]!.body).toEqual({ brief: "wine" });
    answer = [502, { error: "No gallery could be read: Httpster (refused)" }];
    await expect(H.collect_inspiration(ctx, { brief: "wine" })).rejects.toThrow("No gallery could be read: Httpster (refused)");
    for (const odd of [null, {}, { id: "ic_0123456789abcdef" }]) {
      answer = [201, odd];
      await expect(H.collect_inspiration(ctx, { brief: "wine" })).rejects.toThrow(/unexpected form/);
    }
  });

  it("research_web supports url-only inspection without query", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /agent/research": () => [200, { results: [{ title: "Page", url: "https://example.com", source: "url" }], warnings: [] }],
      },
    });
    const res = parseUntrusted(await H.research_web(ctx, { url: "https://example.com", mode: "fetch" }));
    expect(res.results).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ action: "search", url: "https://example.com", mode: "fetch" });
  });

  it("manage_chrome preserves built-in tools from fresh install (config: null) across get, upsert_tool, remove_tool, reorder_tools and refuses empty toolbar", async () => {
    const makeFresh = (initial: CanvasChromeConfig | null = null) => {
      let persisted: CanvasChromeConfig | null = initial;
      const t = makeTestCtx({
        scope: { type: "canvas", canvasId: "main" },
        routes: {
          "GET /chrome": () => [200, { config: persisted }],
          "PUT /chrome": (c) => {
            persisted = c.body.config;
            return [200, { config: persisted }];
          },
          "POST /agent/client-command": () => [200, { ok: true }],
        },
      });
      return { ...t, getPersisted: () => persisted };
    };

    // 1. get on fresh install returns resolved default built-in tools
    const freshGet = makeFresh(null);
    const got = parseUntrusted(await H.manage_chrome(freshGet.ctx, { action: "get" }));
    expect(got.config.tools).toHaveLength(DEFAULT_CANVAS_TOOLS.length);
    expect(got.config.tools.map((t: { id: string }) => t.id)).toEqual(DEFAULT_CANVAS_TOOLS.map((t) => t.id));

    // 2. upsert_tool on fresh install keeps all built-in tools alongside the new tool
    const freshUpsert = makeFresh(null);
    const upserted = parseUntrusted(await H.manage_chrome(freshUpsert.ctx, {
      action: "upsert_tool",
      tool: { id: "custom-align", name: "Align", icon: "grid", placement: "rail", order: 99, action: { kind: "prompt", prompt: "Align nodes" } },
    }));
    expect(upserted.config.tools).toHaveLength(DEFAULT_CANVAS_TOOLS.length + 1);
    for (const def of DEFAULT_CANVAS_TOOLS) {
      expect(upserted.config.tools.some((t: { id: string }) => t.id === def.id)).toBe(true);
    }
    expect(upserted.config.tools.some((t: { id: string }) => t.id === "custom-align")).toBe(true);

    // 3. remove_tool on fresh install removes only the target built-in tool, preserving the rest
    const freshRemove = makeFresh(null);
    const removed = parseUntrusted(await H.manage_chrome(freshRemove.ctx, { action: "remove_tool", toolId: "snap" }));
    expect(removed.config.tools).toHaveLength(DEFAULT_CANVAS_TOOLS.length - 1);
    expect(removed.config.tools.some((t: { id: string }) => t.id === "snap")).toBe(false);
    expect(removed.config.tools.some((t: { id: string }) => t.id === "zoom-in")).toBe(true);

    // 4. reorder_tools on fresh install reorders built-in tools without blanking
    const freshReorder = makeFresh(null);
    const reordered = parseUntrusted(await H.manage_chrome(freshReorder.ctx, {
      action: "reorder_tools",
      placement: "rail",
      order: ["delete", "recipe"],
    }));
    expect(reordered.config.tools).toHaveLength(DEFAULT_CANVAS_TOOLS.length);
    const railIds = reordered.config.tools.filter((t: { placement: string }) => t.placement === "rail").map((t: { id: string }) => t.id);
    expect(railIds.slice(0, 2)).toEqual(["delete", "recipe"]);

    // 5. Removing the sole remaining tool refuses to save an empty toolbar without calling PUT
    const single = makeFresh({
      version: 1,
      tools: [{ id: "zoom-in", name: "Zoom in", icon: "plus", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "zoom-in" } }],
    });
    await expect(H.manage_chrome(single.ctx, { action: "remove_tool", toolId: "zoom-in" }))
      .rejects.toThrow(/refusing to save an empty toolbar; use reset/);
    expect(single.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("delete_canvas sends DELETE before closing peers and never destroys the run's scope peer", async () => {
    const scopePeer = makeFakePeer("main");
    const otherPeer = makeFakePeer("c_other");
    let allowOtherDelete = false;
    const mgr = new CanvasPeerManager({
      config: readConfig(BASE_ENV),
      api: async () => new Response("{}", { status: 200 }),
      initialPeer: scopePeer,
      openPeer: async (id) => (id === "c_other" ? otherPeer : makeFakePeer(id)),
    });
    await mgr.open("c_other");

    const { ctx } = makeTestCtx({
      scope: { type: "canvas", canvasId: "main" },
      canvas: scopePeer.doc,
      peerManager: mgr,
      routes: {
        "DELETE /canvases/main": () => [400, { error: "cannot delete main canvas" }],
        "DELETE /canvases/c_other": () =>
          allowOtherDelete ? [200, { deleted: "c_other" }] : [403, { error: "forbidden" }],
      },
    });

    // Failed DELETE on scope canvas must leave scope peer live and registered
    await expect(H.delete_canvas(ctx, { canvasId: "main" })).rejects.toThrow(/cannot delete main canvas/);
    expect(scopePeer.closed).toBe(false);
    expect(mgr.has("main")).toBe(true);

    // Failed DELETE on non-scope canvas must NOT close its peer prematurely
    await expect(H.delete_canvas(ctx, { canvasId: "c_other" })).rejects.toThrow(/forbidden/);
    expect(otherPeer.closed).toBe(false);
    expect(mgr.has("c_other")).toBe(true);

    // Succeeded DELETE on non-scope canvas closes only the non-scope peer
    allowOtherDelete = true;
    expect(await H.delete_canvas(ctx, { canvasId: "c_other" })).toEqual({ deleted: "c_other" });
    expect(otherPeer.closed).toBe(true);
    expect(mgr.has("c_other")).toBe(false);
    expect(scopePeer.closed).toBe(false);
    expect(mgr.has("main")).toBe(true);
  });
});
