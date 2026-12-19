import {
  createCanvasDoc, createFrame, explode, get, getFrame, getLivePanel, listGroups, listItemNodes,
  listLivePanels, LOCAL, pinWidgetPanel, placeItem, setLocked,
} from "@stash/doc";
import { WORKSPACE_AGENT_TOOLS, WORKSPACE_CANVAS_WRITE_TOOLS, type CanvasChromeConfig, type ComponentArtifact } from "@stash/schema";
import { describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/config";
import { call as makerCall } from "../src/maker/http";
import { toolsForScope } from "../src/mcp-main";
import { CanvasPeerManager, type CanvasHandle } from "../src/peer-manager";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS } from "../src/tools";
import { BASE_ENV, callMcpTool, makeTestCtx, NOW, parseUntrusted } from "./helpers";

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
  it("registers all 40 workspace tools with handlers, descriptions, and proper scope filtering", () => {
    expect(WORKSPACE_AGENT_TOOLS).toHaveLength(40);
    for (const name of WORKSPACE_AGENT_TOOLS) {
      expect(typeof H[name]).toBe("function");
      expect(typeof TOOL_DESCRIPTIONS[name]).toBe("string");
      expect(TOOL_DESCRIPTIONS[name].length).toBeGreaterThan(10);
    }
    const lib = toolsForScope({ type: "library" });
    for (const t of WORKSPACE_CANVAS_WRITE_TOOLS) expect(lib).not.toContain(t);
    for (const crossCanvas of ["list_canvases", "create_canvas", "rename_canvas", "delete_canvas", "place_assets", "manage_picks", "ui_command", "research_web", "save_web_asset", "manage_chrome", "create_component", "update_component", "video_to_component", "undo_run"]) {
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
    const autoCtx = makeTestCtx({ canvas: doc, ownerAutonomy: true }).ctx;
    await H.move_nodes(autoCtx, { nodeIds: [humanA], dx: 50, dy: 25 });
    expect(get<{ left: number }>(doc, "artboards", humanA)?.left).toBe(50);

    const rem = await H.remove_nodes(autoCtx, { nodeIds: [humanA, humanLocked] }) as { removed: string[]; refused: string[] };
    expect(rem.removed).toEqual([humanA]);
    expect(rem.refused).toEqual([humanLocked]);
  });

  it("allows direct paid generation when allowGeneration && ownerAutonomy, but blocks for outside agents", async () => {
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

describe("All 40 Workspace Agent Tools", () => {
  it("handles all 7 board tools", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /boards": (c) => [201, { board: { id: "b1", ...c.body } }],
        "PATCH /boards/b1": (c) => [200, { board: { id: "b1", ...c.body } }],
        "DELETE /boards/b1": () => [200, { deleted: "b1", boardIds: ["b1"], removedSaves: 2 }],
        "POST /boards/b2/merge": (c) => [200, { preview: false, impact: { targetId: "b2", moved: 3, duplicates: 0, deletedBoards: c.body.sourceIds, totalAfter: 5 } }],
        "POST /boards/b2/duplicate": (c) => [201, { preview: false, impact: { sourceId: "b2", title: c.body.title ?? "Copy", items: 5 }, board: { id: "b3", title: c.body.title ?? "Copy" } }],
        "PUT /boards/b2/prefs": (c) => [200, { prefs: { boardId: "b2", sort: c.body.sort, seed: c.body.seed ?? 0 } }],
        "POST /boards/reorder": () => [200, { ok: true }],
      },
    });

    expect(parseUntrusted(await H.create_board(ctx, { title: "Mood", description: "Refs", isPrivate: true })).board.id).toBe("b1");
    expect(parseUntrusted(await H.update_board(ctx, { boardId: "b1", title: "Mood 2", parentId: null, ord: 4 })).board.ord).toBe(4);
    expect(await H.delete_board(ctx, { boardId: "b1" })).toMatchObject({ deleted: "b1" });
    expect(await H.merge_boards(ctx, { targetId: "b2", sourceIds: ["b1"], deleteSources: true })).toMatchObject({ impact: { moved: 3 } });
    expect(parseUntrusted(await H.duplicate_board(ctx, { boardId: "b2", title: "Mood Clone" })).board.id).toBe("b3");
    expect(await H.set_board_prefs(ctx, { boardId: "b2", sort: "random", seed: 42 })).toMatchObject({ prefs: { sort: "random", seed: 42 } });
    expect(await H.reorder_boards(ctx, { boardIds: ["b3", "b2"] })).toMatchObject({ ok: true, boardIds: ["b3", "b2"] });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /boards", "PATCH /boards/b1", "DELETE /boards/b1", "POST /boards/b2/merge",
      "POST /boards/b2/duplicate", "PUT /boards/b2/prefs", "POST /boards/reorder",
    ]);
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

  it("handles manage_picks (list, add, set_role, reorder, remove, clear)", async () => {
    let picks: Array<{ canvasId: string; itemId: string; part: string | null; role: string | null; ord: number; createdAt: string }> = [];
    const { ctx } = makeTestCtx({
      routes: {
        "GET /picks": () => [200, { picks }],
        "POST /picks": (c) => {
          picks.push({ canvasId: c.body.canvasId, itemId: c.body.itemId, part: c.body.part ?? null, role: c.body.role ?? null, ord: picks.length, createdAt: NOW });
          return [200, { picks: [...picks] }];
        },
        "PATCH /picks": (c) => {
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
    const reordered = parseUntrusted(await H.manage_picks(ctx, { action: "reorder", items: [{ itemId: "i2" }, { itemId: "i1" }] }));
    expect(reordered.picks.map((p: { itemId: string; role: string }) => [p.itemId, p.role])).toEqual([["i2", "motion"], ["i1", "palette"]]);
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

    // Deleting canvas closes its cached peer
    expect(await H.delete_canvas(ctx, { canvasId: "c_target" })).toEqual({ deleted: "c_target" });
    expect(targetPeer.closed).toBe(true);
    expect(mgr.has("c_target")).toBe(false);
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
        "POST /components": () => [201, { artifact }],
        "PATCH /components/art_42": (c) => [200, { artifact: { ...artifact, ...c.body, version: 2 } }],
        "POST /agent/video-to-component": () => [200, { artifact: { ...artifact, id: "art_vid", title: "Video Widget" }, interactionModel: { states: ["idle", "hover"] }, keyframes: 6, warnings: [] }],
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

    // create_component + update_component + video_to_component (both pinning to canvas!)
    const createdComp = parseUntrusted(await H.create_component(ctx, { title: "Spring Button", runtime: "html", code: "<button>Click</button>", pinToCanvas: true }));
    expect(createdComp.pinned.panelId).toBeTruthy();
    const updatedComp = parseUntrusted(await H.update_component(ctx, { artifactId: "art_42", title: "Spring Button v2" }));
    expect(updatedComp.artifact.version).toBe(2);
    const vidComp = parseUntrusted(await H.video_to_component(ctx, { itemId: "v1", instructions: "Replicate hover spring", pinToCanvas: true }));
    expect(vidComp.keyframes).toBe(6);
    expect(vidComp.pinned.panelId).toBeTruthy();
    expect(listLivePanels(doc)).toHaveLength(2);

    // undo_run by receiptId and by runId
    expect(parseUntrusted(await H.undo_run(ctx, { receiptId: "rec_direct" }))).toMatchObject({ undone: true, summary: "Undid rec_direct" });
    expect(parseUntrusted(await H.undo_run(ctx, { runId: "r_target" }))).toMatchObject({ undone: true, receiptId: "rec_1", runId: "r_target" });

    // Verify end-to-end MCP tool call registration for a new workspace tool
    const mcpRes = await callMcpTool(ctx, "ui_command", { command: { type: "close_modal" } });
    expect(mcpRes.isError).toBe(false);
    expect(calls.some((c) => c.path === "/agent/client-command" && c.body.command.type === "close_modal")).toBe(true);
  });
});
