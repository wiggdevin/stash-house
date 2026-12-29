import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_ACTIVE_TOOL_NAMES,
  AGENT_TOOL_INPUTS,
  AGENT_TOOL_NAMES,
  AgentContextSchema,
  AgentReceiptSchema,
  CANVAS_READ_TOOLS,
  CANVAS_WRITE_TOOLS,
  CanvasChromeConfigSchema,
  CanvasToolDefSchema,
  ChatEventSchema,
  ChatRequestSchema,
  ClientCommandSchema,
  ComponentArtifactSchema,
  FENCED_RUN_TOOLS,
  LivePanelNodeSchema,
  LoopRequestSchema,
  PickMutationInputSchema,
  PickRecordSchema,
  ProvenanceSchema,
  RenameCanvasInputSchema,
  ReorderBoardsInputSchema,
  SEAT_RUN_TOOLS,
  ToolMacroStepSchema,
  UpdateBoardInputSchema,
  WORKSPACE_AGENT_TOOLS,
  WORKSPACE_AGENT_TOOL_INPUTS,
  WORKSPACE_CANVAS_WRITE_TOOLS,
  readStoredEvents,
} from "../src/index";
import { bad, ok, placed } from "./_helpers";

describe("WorkspaceContext, ClientCommand, ChatEvent and ChatRequest extensions", () => {
  it("accepts all new optional live WorkspaceContext fields and remains strict", () => {
    const full = {
      surface: "library" as const,
      selectedNodeIds: ["n1"],
      itemIds: ["it1"],
      route: "/library?tab=ui&q=glass",
      activeCanvasId: "main",
      activeMakeId: `m_${"a".repeat(32)}`,
      query: {
        q: "glass",
        tab: "ui",
        type: "ui",
        kinds: ["image", "site-template"],
        sources: ["savee"],
        colors: ["#0E0E0E"],
        sort: "newest",
        match: "all",
        favorite: true,
      },
      visibleItemIds: ["it1", "it2"],
      activeModal: { kind: "item", id: "it1" },
      inspector: { open: true, targetId: "n1" },
      revision: 12,
    };
    expect(AgentContextSchema.parse(full)).toMatchObject({
      route: "/library?tab=ui&q=glass",
      activeCanvasId: "main",
      revision: 12,
      inspector: { open: true, targetId: "n1" },
    });
    ok(AgentContextSchema, { surface: "canvas" });
    bad(AgentContextSchema, { surface: "canvas", revision: -1 });
    bad(AgentContextSchema, { surface: "canvas", revision: 1.5 });
    bad(AgentContextSchema, { surface: "canvas", route: "x".repeat(301) });
    bad(AgentContextSchema, { surface: "library", query: { unknown: 1 } });
    bad(AgentContextSchema, { surface: "library", activeModal: { kind: "item", extra: true } });
    bad(AgentContextSchema, { surface: "library", inspector: { open: true, extra: 1 } });
  });

  it("validates all 10 ClientCommand variants and ChatEvent client_command/receipt", () => {
    const commands = [
      { type: "navigate", href: "/canvas/main" },
      { type: "apply_filters", query: { q: "brutalist", favorite: true } },
      { type: "select_items", ids: ["it1", "it2"], mode: "replace" },
      { type: "select_items", ids: [], mode: "clear" },
      { type: "open_item", id: "it1", modal: true },
      { type: "close_modal" },
      { type: "focus_nodes", ids: ["n1"], select: true },
      { type: "set_viewport", x: 100, y: -50, zoom: 1.5, fit: false },
      { type: "open_inspector", targetId: "n1", open: true },
      { type: "activate_action", actionId: "export_png", payload: { scale: 2 } },
      { type: "interact_preview", targetId: "lp1", action: "click", selector: "button.primary", x: 12, y: 24 },
      { type: "interact_preview", action: "type", selector: "input", text: "Hello" },
      { type: "interact_preview", action: "resize", width: 800, height: 600 },
    ] as const;

    for (const command of commands) {
      ok(ClientCommandSchema, command, command.type);
      const ev = { type: "client_command", commandId: "cmd_1", command };
      ok(ChatEventSchema, ev, `event:${command.type}`);
      expect(readStoredEvents([ev])).toEqual([ev]);
    }

    bad(ClientCommandSchema, { type: "navigate", href: "" });
    bad(ClientCommandSchema, { type: "close_modal", extra: 1 });
    bad(ClientCommandSchema, { type: "set_viewport", zoom: 0 });
    bad(ClientCommandSchema, { type: "interact_preview", action: "drag" });
    bad(ClientCommandSchema, { type: "unknown_cmd" });

    const receipt = { type: "receipt", receiptId: "rc_1", summary: "Created board and saved 3 items", undoable: true, changeCount: 4 };
    ok(ChatEventSchema, receipt);
    expect(readStoredEvents([receipt])).toEqual([receipt]);
    bad(ChatEventSchema, { ...receipt, changeCount: -1 });
    bad(ChatEventSchema, { ...receipt, extra: 1 });
    bad(ChatEventSchema, { type: "client_command", commandId: "c1", command: { type: "close_modal" }, extra: 1 });
  });

  it("supports autonomous on ChatRequestSchema and expanded search_library filters", () => {
    const base = { scope: { type: "library" }, message: "organize my boards", context: { surface: "library" } };
    expect(ChatRequestSchema.parse({ ...base, allowGeneration: true, autonomous: true })).toMatchObject({
      allowGeneration: true,
      autonomous: true,
    });
    expect(ChatRequestSchema.parse(base).autonomous).toBeUndefined();
    bad(ChatRequestSchema, { ...base, autonomous: "yes" });

    const sl = AGENT_TOOL_INPUTS.search_library;
    ok(sl, {
      q: "editorial",
      type: "web",
      kinds: ["site-template", "image"],
      sources: ["savee", "awwwards"],
      colors: ["#0E0E0E", "F2EFE8"],
      tab: "web-design",
      sort: "newest",
      match: "any",
      favorite: true,
      limit: 20,
      cursor: "0",
    });
    bad(sl, { type: "not-a-type" });
    bad(sl, { match: "fuzzy" });
    bad(sl, { sort: "random" });
    bad(sl, { tab: "Bad Tab!" });
    for (const [k, v] of Object.entries({ type: "ui", kinds: ["image"], sources: ["savee"], colors: ["#000000"], tab: "ui", sort: "newest", match: "all" })) {
      const r = sl.safeParse({ similarTo: "lib-1", [k]: v });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message)).toEqual([`similarTo combines only with limit; remove ${k}`]);
    }
  });

  it("keeps LoopRequestSchema accepting up to 4 seats for runtime 400 validation", () => {
    const seat = { model: "claude-opus-5-6" };
    ok(LoopRequestSchema, { canvasId: "main", brief: "explore", seats: [seat, seat, seat, seat], rounds: 1 });
    bad(LoopRequestSchema, { canvasId: "main", brief: "explore", seats: [seat, seat, seat, seat, seat], rounds: 1 });
  });
});

describe("New domain schemas and API/node extensions", () => {
  it("validates PickRecord, PickMutationInput, AgentReceipt, ToolMacroStep, CanvasToolDef, CanvasChromeConfig, ComponentArtifact", () => {
    ok(PickRecordSchema, { canvasId: "main", itemId: "it1", part: null, role: "background", ord: 0, createdAt: "2026-12-19T00:00:00Z" });
    bad(PickRecordSchema, { canvasId: "../bad", itemId: "it1", part: null, role: null, ord: 0, createdAt: "now" });

    ok(PickMutationInputSchema, { action: "add", canvasId: "main", itemId: "it1", role: "component" });
    ok(PickMutationInputSchema, { action: "remove", itemId: "it1", part: "assets[0]" });
    ok(PickMutationInputSchema, { action: "set_role", itemId: "it1", role: null });
    ok(PickMutationInputSchema, { action: "reorder", items: [{ itemId: "it1" }, { itemId: "it2", part: null }] });
    ok(PickMutationInputSchema, { action: "clear" });
    ok(PickMutationInputSchema, { action: "list" });
    bad(PickMutationInputSchema, { action: "reorder", items: [] });

    ok(AgentReceiptSchema, {
      id: "rc_1",
      runId: "r_1",
      scope: "canvas:main",
      summary: "Placed 2 items",
      createdAt: "2026-12-19T00:00:00Z",
      undoneAt: null,
      changes: [{ kind: "node_create", nodeId: "n1" }],
    });
    bad(AgentReceiptSchema, { id: "", runId: "r_1", scope: "library", summary: "x", createdAt: "t", undoneAt: null, changes: [] });

    ok(ToolMacroStepSchema, { command: "set_viewport", args: { fit: true } });
    bad(ToolMacroStepSchema, { command: "" });

    const tools = [
      { id: "t_select", name: "Select", icon: "mouse-pointer", placement: "rail", order: 0, builtIn: true, shortcut: "V", action: { kind: "builtin", ref: "select" } },
      { id: "t_fit", name: "Fit & inspect", icon: "maximize", placement: "more", order: 1, action: { kind: "macro", steps: [{ command: "set_viewport", args: { fit: true } }] } },
      { id: "t_swatch", name: "Color lab", icon: "palette", placement: "tray", order: 2, hidden: false, action: { kind: "widget", artifactId: "cmp_1" } },
      { id: "t_critique", name: "Critique", icon: "sparkles", placement: "sidebar", order: 3, action: { kind: "prompt", prompt: "Critique the typography contrast" } },
    ] as const;
    for (const tool of tools) ok(CanvasToolDefSchema, tool, tool.id);
    ok(CanvasChromeConfigSchema, { version: 1, tools, updatedAt: "2026-12-19T00:00:00Z" });
    bad(CanvasChromeConfigSchema, { version: 2, tools });

    ok(ComponentArtifactSchema, {
      id: "cmp_1",
      title: "Spring Dial",
      version: 1,
      runtime: "react",
      code: "export default function Dial() { return <button>Spin</button>; }",
      css: ".dial { color: #fff; }",
      propsSchema: { type: "object", properties: { label: { type: "string" } } },
      defaultProps: { label: "Spin" },
      sourceItemId: "u_video1",
      interactionModel: { states: ["idle", "pressed"], spring: { stiffness: 320, damping: 24 } },
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-19T00:00:00Z",
    });
    bad(ComponentArtifactSchema, {
      id: "cmp_1",
      title: "Bad",
      version: 0,
      runtime: "svelte",
      code: "",
      createdAt: "t",
      updatedAt: "t",
    });

    ok(ProvenanceSchema, {
      origin: "user",
      source: "stash-studio",
      sourceUrl: null,
      packetPath: null,
      packetType: null,
      run: null,
      derivedFrom: null,
      componentArtifactId: "cmp_1",
      sourceMeta: {},
    });
  });

  it("validates UpdateBoardInputSchema, ReorderBoardsInputSchema, RenameCanvasInputSchema and LivePanelNodeSchema extensions", () => {
    ok(UpdateBoardInputSchema, { parentId: "b_parent" });
    ok(UpdateBoardInputSchema, { parentId: null });
    ok(UpdateBoardInputSchema, { ord: 0 });
    ok(UpdateBoardInputSchema, { ord: 100_000 });
    bad(UpdateBoardInputSchema, { ord: -1 });
    bad(UpdateBoardInputSchema, { ord: 100_001 });
    bad(UpdateBoardInputSchema, {});

    ok(ReorderBoardsInputSchema, { boardIds: ["b1", "b2"], parentId: null });
    bad(ReorderBoardsInputSchema, { boardIds: [] });
    bad(ReorderBoardsInputSchema, { boardIds: ["b1", "b1"] });

    ok(RenameCanvasInputSchema, { title: "Campaign Q2" });
    bad(RenameCanvasInputSchema, { title: "   " });

    const lp = placed({
      id: "lp1",
      type: "live-panel",
      name: "Widget",
      width: 360,
      height: 300,
      libraryId: "chat",
      version: 1,
      source: 'root = Note("hi")',
      targetIds: [],
      state: {},
      artifactId: "cmp_1",
      props: { label: "Spin" },
      title: "Spring Dial",
    });
    ok(LivePanelNodeSchema, lp);
    bad(LivePanelNodeSchema, { ...lp, artifactId: "" });
  });
});

describe("Workspace agent tools registration, scoping and input validation", () => {
  const EXPECTED_CANVAS_ONLY = [
    "rename_node",
    "duplicate_nodes",
    "set_node_lock",
    "set_node_visibility",
    "transform_node",
    "set_item_display",
    "set_item_view",
    "detach_node",
    "reorder_nodes",
    "resize_frame_preset",
    "update_storyboard_shot",
    "manage_live_panel",
  ] as const;

  const EXPECTED_WORKSPACE_WIDE = [
    "create_board",
    "update_board",
    "delete_board",
    "merge_boards",
    "duplicate_board",
    "set_board_prefs",
    "reorder_boards",
    "manage_saves",
    "create_item",
    "update_item",
    "delete_item",
    "crop_item",
    "set_favorite",
    "manage_pills",
    "manage_picks",
    "list_canvases",
    "create_canvas",
    "rename_canvas",
    "delete_canvas",
    "place_assets",
    "ui_command",
    "research_web",
    "collect_inspiration",
    "save_web_asset",
    "manage_chrome",
    "list_components",
    "get_component",
    "create_component",
    "update_component",
    "video_to_component",
    "undo_run",
  ] as const;

  it("registers all 43 workspace agent tools in exact scopes without changing fenced/seat/canvas-read sets", () => {
    expect(WORKSPACE_AGENT_TOOLS).toHaveLength(43);
    expect([...WORKSPACE_AGENT_TOOLS].sort()).toEqual([...EXPECTED_CANVAS_ONLY, ...EXPECTED_WORKSPACE_WIDE].sort());
    expect([...WORKSPACE_CANVAS_WRITE_TOOLS].sort()).toEqual([...EXPECTED_CANVAS_ONLY].sort());

    for (const name of WORKSPACE_AGENT_TOOLS) {
      expect(AGENT_TOOL_NAMES).toContain(name);
      expect(AGENT_ACTIVE_TOOL_NAMES).toContain(name);
      // Every MCP tool input schema must serialize to a top-level JSON Schema object
      const jsonSchema = z.toJSONSchema(AGENT_TOOL_INPUTS[name]);
      expect(jsonSchema.type, name).toBe("object");
      // Every tool must reject unexpected properties
      bad(AGENT_TOOL_INPUTS[name], { __extra: 1 }, `${name}:extra`);
    }

    for (const name of EXPECTED_CANVAS_ONLY) {
      expect(CANVAS_WRITE_TOOLS).toContain(name);
    }
    for (const name of EXPECTED_WORKSPACE_WIDE) {
      expect(CANVAS_WRITE_TOOLS).not.toContain(name);
      expect(CANVAS_READ_TOOLS).not.toContain(name);
    }

    expect(CANVAS_READ_TOOLS).toEqual(["get_canvas", "get_card", "get_reference", "view_frame", "get_canvas_history"]);
    expect(FENCED_RUN_TOOLS).toEqual([
      "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
      "view_items", "view_frame", "set_text", "set_style", "report_friction",
    ]);
    expect(SEAT_RUN_TOOLS).toEqual([
      "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_card", "get_reference", "get_canvas_history", "get_design_skill",
      "view_items", "view_frame", "build_site", "read_site", "change_site", "edit_site", "rebuild_site_section", "report_friction",
    ]);
  });

  it("validates representative valid and invalid inputs for all 40 new tool schemas", () => {
    const validCases: Record<keyof typeof WORKSPACE_AGENT_TOOL_INPUTS, unknown> = {
      create_board: { title: "Motion refs", description: "Kinetic type", isPrivate: false },
      update_board: { boardId: "b1", title: "Motion II", ord: 2 },
      delete_board: { boardId: "b1" },
      merge_boards: { targetId: "b1", sourceIds: ["b2", "b3"], deleteSources: true },
      duplicate_board: { boardId: "b1", title: "Copy" },
      set_board_prefs: { boardId: "b1", sort: "random", seed: 42 },
      reorder_boards: { boardIds: ["b2", "b1"], parentId: null },
      manage_saves: { action: "add", boardId: "b1", itemIds: ["it1"] },
      create_item: { kind: "prompt", title: "Hero prompt", payload: { text: "Editorial lighting" } },
      update_item: { itemId: "u_1", tags: ["editorial"] },
      delete_item: { itemId: "u_1" },
      crop_item: { itemId: "u_1", x: 10, y: 20, width: 400, height: 300 },
      set_favorite: { itemId: "it1", favorite: true },
      manage_pills: { action: "create", label: "Warm UI", filter: { kinds: ["image"], colors: ["#FF6600"] } },
      manage_picks: { action: "add", canvasId: "main", itemId: "it1", role: "background" },
      list_canvases: {},
      create_canvas: { title: "Brand Sprint" },
      rename_canvas: { canvasId: "main", title: "Main Studio" },
      delete_canvas: { canvasId: "sprint-1" },
      place_assets: { canvasId: "main", items: [{ itemId: "it1", display: "card" }], layout: "grid", gap: 24 },
      rename_node: { nodeId: "n1", name: "Hero Frame" },
      duplicate_nodes: { nodeIds: ["n1"], dx: 40, dy: 0 },
      set_node_lock: { nodeIds: ["n1"], locked: true },
      set_node_visibility: { nodeIds: ["n1"], visible: false },
      transform_node: { nodeId: "n1", left: 100, top: 200, angle: 15 },
      set_item_display: { nodeId: "n1", display: "sheet" },
      set_item_view: { nodeId: "n1", view: { viewSampleText: "Aa Bb", viewFontSize: 48 } },
      detach_node: { nodeId: "n1" },
      reorder_nodes: { nodeIds: ["n1"], where: "front" },
      resize_frame_preset: { frameId: "f1", presetId: "ad-story" },
      update_storyboard_shot: { frameId: "f1", shotCaption: "Opening wide", shotCamera: "push-in", shotDurationS: 3 },
      manage_live_panel: { action: "pin", artifactId: "cmp_1", title: "Dial", x: 0, y: 0 },
      ui_command: { command: { type: "navigate", href: "/canvas/main" } },
      research_web: { query: "swiss poster grids", mode: "search", limit: 5 },
      collect_inspiration: { brief: "a wine management app" },
      save_web_asset: { url: "https://example.com/poster.png", kind: "image", boardId: "b1", placeOnCanvas: true },
      manage_chrome: { action: "get" },
      list_components: { limit: 20 },
      get_component: { artifactId: "cmp_1" },
      create_component: { title: "Dial", runtime: "html", code: "<button>Go</button>", pinToCanvas: true },
      update_component: { artifactId: "cmp_1", css: "button { color: red; }" },
      video_to_component: { itemId: "v1" },
      undo_run: { receiptId: "rc_1" },
    };

    for (const [name, sample] of Object.entries(validCases)) {
      ok(WORKSPACE_AGENT_TOOL_INPUTS[name as keyof typeof WORKSPACE_AGENT_TOOL_INPUTS], sample, name);
    }

    // Targeted invalid cases for refinements & guards
    bad(WORKSPACE_AGENT_TOOL_INPUTS.update_board, { boardId: "b1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_saves, { action: "add", boardId: "b1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_saves, { action: "remove" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_saves, { action: "move", boardId: "b1", saveIds: ["s1"] });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_saves, { action: "reorder" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.update_item, { itemId: "u_1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_pills, { action: "create", label: "Missing filter" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_pills, { action: "delete" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_picks, { action: "add" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_picks, { action: "reorder" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.transform_node, { nodeId: "n1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.set_item_view, { nodeId: "n1", view: { badKey: 1 } });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.set_item_view, { nodeId: "n1", view: {} });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.resize_frame_preset, { frameId: "f1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.resize_frame_preset, { frameId: "f1", width: 500 });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.update_storyboard_shot, { frameId: "f1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_live_panel, { action: "pin" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_live_panel, { action: "update_state", panelId: "lp1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_live_panel, { action: "remove" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_chrome, { action: "upsert_tool" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_chrome, { action: "remove_tool" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.manage_chrome, { action: "reorder_tools" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.update_component, { artifactId: "cmp_1" });
    bad(WORKSPACE_AGENT_TOOL_INPUTS.video_to_component, { itemId: "v1", runtime: "react" });
    expect(WORKSPACE_AGENT_TOOL_INPUTS.undo_run.safeParse({}).success).toBe(true); // the chat's latest undoable reply
  });
});
