import { z } from "zod";
import { ReorderBoardsInputSchema } from "./api";
import { VIEW_KEY_PATTERN, WORLD_LIMIT } from "./canvas";
import { GenPanelSourceFields, GenPanelStateSchema, GenPanelTargetIdsSchema } from "./genui";
import { CanvasDisplaySchema, ReferenceTypeSchema } from "./kinds";
import { BoardSortSchema, SavedFilterSchema } from "./maker/library";
import { FramePresetIdSchema } from "./maker/makes";
import { ShotPatchSchema } from "./maker/nodes";
import { PICKS_MAX } from "./maker/picks";
import { frameSize, itemId, nnInt, nodeId, part, posInt, str, trimStr } from "./maker/shared";
import { HexSchema } from "./primitives";
import { CreatableKindSchema, HttpUrlSchema } from "./user-items";

const canvasId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const worldNumber = z.number().min(-1_000_000).max(1_000_000);
const nodeIds = z.array(nodeId).min(1).max(100);
const pickRoleStr = z.string().trim().min(1).max(40);

export const ClientCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("navigate"), href: z.string().min(1).max(2000) }),
  z.strictObject({ type: z.literal("apply_filters"), query: z.record(z.string(), z.unknown()) }),
  z.strictObject({ type: z.literal("select_items"), ids: z.array(z.string().min(1).max(200)).max(500), mode: z.enum(["replace", "add", "clear"]).optional() }),
  z.strictObject({ type: z.literal("open_item"), id: z.string().min(1).max(200), modal: z.boolean().optional() }),
  z.strictObject({ type: z.literal("close_modal") }),
  z.strictObject({ type: z.literal("focus_nodes"), ids: z.array(nodeId).max(200), select: z.boolean().optional() }),
  z.strictObject({
    type: z.literal("set_viewport"),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    zoom: z.number().positive().finite().optional(),
    fit: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal("open_inspector"), targetId: z.string().min(1).max(200).optional(), open: z.boolean() }),
  z.strictObject({ type: z.literal("activate_action"), actionId: z.string().min(1).max(120), payload: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({
    type: z.literal("interact_preview"),
    targetId: z.string().min(1).max(200).optional(),
    action: z.enum(["click", "hover", "scroll", "resize", "type"]),
    selector: z.string().max(500).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    width: z.number().positive().finite().optional(),
    height: z.number().positive().finite().optional(),
    text: z.string().max(5000).optional(),
  }),
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;

export const PickRecordSchema = z.strictObject({
  canvasId,
  itemId,
  part: str(100).nullable(),
  role: str(40).nullable(),
  ord: nnInt,
  createdAt: z.string(),
});
export type PickRecord = z.infer<typeof PickRecordSchema>;

export const PickMutationInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), canvasId: canvasId.optional(), itemId, part, role: pickRoleStr.nullable().optional() }),
  z.strictObject({ action: z.literal("remove"), canvasId: canvasId.optional(), itemId, part }),
  z.strictObject({ action: z.literal("set_role"), canvasId: canvasId.optional(), itemId, part, role: pickRoleStr.nullable() }),
  z.strictObject({ action: z.literal("reorder"), canvasId: canvasId.optional(), items: z.array(z.strictObject({ itemId, part })).min(1).max(PICKS_MAX) }),
  z.strictObject({ action: z.literal("clear"), canvasId: canvasId.optional() }),
  z.strictObject({ action: z.literal("list"), canvasId: canvasId.optional() }),
]);
export type PickMutationInput = z.infer<typeof PickMutationInputSchema>;

export const AgentReceiptSchema = z.strictObject({
  id: z.string().min(1).max(120),
  runId: z.string().min(1).max(120),
  scope: z.string().min(1).max(120),
  summary: z.string().max(1000),
  createdAt: z.string(),
  undoneAt: z.string().nullable(),
  changes: z.array(z.record(z.string(), z.unknown())),
});
export type AgentReceipt = z.infer<typeof AgentReceiptSchema>;

export const ToolMacroStepSchema = z.strictObject({
  command: z.string().min(1).max(120),
  args: z.record(z.string(), z.unknown()).optional(),
});
export type ToolMacroStep = z.infer<typeof ToolMacroStepSchema>;

export const CanvasToolPlacementSchema = z.enum(["rail", "more", "tray", "sidebar"]);
export type CanvasToolPlacement = z.infer<typeof CanvasToolPlacementSchema>;

export const CanvasToolActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("builtin"), ref: z.string().min(1).max(120) }),
  z.strictObject({ kind: z.literal("macro"), steps: z.array(ToolMacroStepSchema).min(1).max(32) }),
  z.strictObject({ kind: z.literal("widget"), artifactId: z.string().min(1).max(120) }),
  z.strictObject({ kind: z.literal("prompt"), prompt: trimStr(4000) }),
]);
export type CanvasToolAction = z.infer<typeof CanvasToolActionSchema>;

export const CanvasToolDefSchema = z.strictObject({
  id: z.string().min(1).max(120),
  name: trimStr(80),
  icon: z.string().min(1).max(80),
  placement: CanvasToolPlacementSchema,
  order: z.number().finite(),
  hidden: z.boolean().optional(),
  shortcut: z.string().max(40).optional(),
  builtIn: z.boolean().optional(),
  action: CanvasToolActionSchema,
});
export type CanvasToolDef = z.infer<typeof CanvasToolDefSchema>;

export const CanvasChromeConfigSchema = z.strictObject({
  version: z.literal(1),
  tools: z.array(CanvasToolDefSchema).max(64),
  updatedAt: z.string().optional(),
});
export type CanvasChromeConfig = z.infer<typeof CanvasChromeConfigSchema>;

export const ComponentRuntimeSchema = z.enum(["declarative", "html", "react"]);
export type ComponentRuntime = z.infer<typeof ComponentRuntimeSchema>;

export const COMPONENT_CODE_MAX = 200_000;
export const COMPONENT_CSS_MAX = 100_000;

export const ComponentArtifactSchema = z.strictObject({
  id: z.string().min(1).max(120),
  title: trimStr(200),
  version: posInt,
  runtime: ComponentRuntimeSchema,
  code: z.string().min(1).max(COMPONENT_CODE_MAX),
  css: z.string().max(COMPONENT_CSS_MAX).optional(),
  propsSchema: z.record(z.string(), z.unknown()).optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  sourceItemId: itemId.nullable().optional(),
  interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ComponentArtifact = z.infer<typeof ComponentArtifactSchema>;

export const WORKSPACE_AGENT_TOOL_INPUTS = {
  // Boards
  create_board: z.strictObject({
    title: trimStr(200),
    description: str(2000).nullable().optional(),
    parentId: itemId.nullable().optional(),
    isPrivate: z.boolean().optional(),
  }),
  update_board: z.strictObject({
    boardId: itemId,
    title: trimStr(200).optional(),
    description: str(2000).nullable().optional(),
    isPrivate: z.boolean().optional(),
    cover: itemId.nullable().optional(),
    parentId: itemId.nullable().optional(),
    ord: z.number().int().min(0).max(100_000).optional(),
  }).refine(
    (v) => v.title !== undefined || v.description !== undefined || v.isPrivate !== undefined || v.cover !== undefined || v.parentId !== undefined || v.ord !== undefined,
    { message: "give at least one field to update" },
  ),
  delete_board: z.strictObject({ boardId: itemId }),
  merge_boards: z.strictObject({
    targetId: itemId,
    sourceIds: z.array(itemId).min(1).max(20),
    deleteSources: z.boolean().optional(),
  }),
  duplicate_board: z.strictObject({
    boardId: itemId,
    title: trimStr(200).optional(),
  }),
  set_board_prefs: z.strictObject({
    boardId: itemId,
    sort: BoardSortSchema,
    seed: nnInt.optional(),
  }),
  reorder_boards: ReorderBoardsInputSchema,

  // Saves & Library
  manage_saves: z.strictObject({
    action: z.enum(["add", "remove", "move", "copy", "reorder"]),
    boardId: itemId.optional(),
    destinationId: itemId.optional(),
    itemIds: z.array(itemId).min(1).max(500).optional(),
    saveIds: z.array(itemId).min(1).max(500).optional(),
    saveId: itemId.optional(),
    part,
    before: str(200).nullable().optional(),
    after: str(200).nullable().optional(),
  }).superRefine((v, ctx) => {
    if (v.action === "add") {
      if (!v.boardId) ctx.addIssue({ code: "custom", path: ["boardId"], message: "boardId is required for add" });
      if (!v.itemIds?.length) ctx.addIssue({ code: "custom", path: ["itemIds"], message: "itemIds is required for add" });
    } else if (v.action === "remove") {
      if (!v.saveIds?.length && !(v.boardId && v.itemIds?.length)) {
        ctx.addIssue({ code: "custom", path: ["saveIds"], message: "give saveIds or boardId with itemIds for remove" });
      }
    } else if (v.action === "move" || v.action === "copy") {
      if (!v.boardId) ctx.addIssue({ code: "custom", path: ["boardId"], message: `boardId is required for ${v.action}` });
      if (!v.destinationId) ctx.addIssue({ code: "custom", path: ["destinationId"], message: `destinationId is required for ${v.action}` });
      if (!v.saveIds?.length) ctx.addIssue({ code: "custom", path: ["saveIds"], message: `saveIds is required for ${v.action}` });
    } else if (v.action === "reorder") {
      if (!v.saveId) ctx.addIssue({ code: "custom", path: ["saveId"], message: "saveId is required for reorder" });
    }
  }),
  create_item: z.strictObject({
    kind: CreatableKindSchema,
    title: trimStr(200),
    summary: z.string().trim().max(2000).nullable().optional(),
    tags: z.array(trimStr(60)).max(30).optional(),
    referenceType: ReferenceTypeSchema.optional(),
    colors: z.array(HexSchema).max(16).optional(),
    owned: z.boolean().optional(),
    boardId: itemId.nullable().optional(),
    sourceUrl: HttpUrlSchema.optional(),
    payload: z.record(z.string(), z.unknown()),
  }),
  update_item: z.strictObject({
    itemId,
    title: trimStr(200).optional(),
    summary: z.string().trim().max(2000).nullable().optional(),
    tags: z.array(trimStr(60)).max(30).optional(),
    referenceType: ReferenceTypeSchema.nullable().optional(),
    colors: z.array(HexSchema).max(16).optional(),
    owned: z.boolean().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }).refine(
    (v) => v.title !== undefined || v.summary !== undefined || v.tags !== undefined || v.referenceType !== undefined || v.colors !== undefined || v.owned !== undefined || v.payload !== undefined,
    { message: "give at least one field to update" },
  ),
  delete_item: z.strictObject({ itemId }),
  crop_item: z.strictObject({
    itemId,
    x: z.number().int().nonnegative().max(1_000_000),
    y: z.number().int().nonnegative().max(1_000_000),
    width: z.number().int().positive().max(1_000_000),
    height: z.number().int().positive().max(1_000_000),
    sourceWidth: z.number().int().positive().max(1_000_000).optional(),
    sourceHeight: z.number().int().positive().max(1_000_000).optional(),
    boardId: itemId.optional(),
  }),
  set_favorite: z.strictObject({ itemId, favorite: z.boolean() }),
  manage_pills: z.strictObject({
    action: z.enum(["list", "create", "update", "delete"]),
    pillId: z.string().min(1).max(60).optional(),
    label: trimStr(40).optional(),
    filter: SavedFilterSchema.optional(),
    hidden: z.boolean().optional(),
    before: str(60).nullable().optional(),
    after: str(60).nullable().optional(),
  }).superRefine((v, ctx) => {
    if (v.action === "create") {
      if (!v.label) ctx.addIssue({ code: "custom", path: ["label"], message: "label is required for create" });
      if (!v.filter) ctx.addIssue({ code: "custom", path: ["filter"], message: "filter is required for create" });
    } else if (v.action === "update" || v.action === "delete") {
      if (!v.pillId) ctx.addIssue({ code: "custom", path: ["pillId"], message: `pillId is required for ${v.action}` });
    }
  }),

  // Picks
  manage_picks: z.strictObject({
    action: z.enum(["list", "add", "remove", "set_role", "reorder", "clear"]),
    canvasId: canvasId.optional(),
    itemId: itemId.optional(),
    part,
    role: pickRoleStr.nullable().optional(),
    items: z.array(z.strictObject({ itemId, part })).min(1).max(PICKS_MAX).optional(),
  }).superRefine((v, ctx) => {
    if (v.action === "add" || v.action === "remove" || v.action === "set_role") {
      if (!v.itemId) ctx.addIssue({ code: "custom", path: ["itemId"], message: `itemId is required for ${v.action}` });
    } else if (v.action === "reorder" && !v.items?.length) {
      ctx.addIssue({ code: "custom", path: ["items"], message: "items is required for reorder" });
    }
  }),

  // Canvases & Cross-Canvas
  list_canvases: z.strictObject({}),
  create_canvas: z.strictObject({ id: canvasId.optional(), title: trimStr(200) }),
  rename_canvas: z.strictObject({ canvasId, title: trimStr(200) }),
  delete_canvas: z.strictObject({ canvasId }),
  place_assets: z.strictObject({
    canvasId: canvasId.optional(),
    items: z.array(z.strictObject({
      itemId,
      part,
      x: worldNumber.optional(),
      y: worldNumber.optional(),
      display: CanvasDisplaySchema.optional(),
      parentId: str(100).nullable().optional(),
    })).min(1).max(100),
    layout: z.enum(["grid", "row", "column", "free"]).optional(),
    gap: z.number().min(0).max(1000).optional(),
    sectionName: trimStr(200).optional(),
  }),

  // Complete Canvas Doc Ops (canvas-only)
  rename_node: z.strictObject({ nodeId, name: trimStr(200) }),
  duplicate_nodes: z.strictObject({ nodeIds, dx: worldNumber.optional(), dy: worldNumber.optional() }),
  set_node_lock: z.strictObject({ nodeIds, locked: z.boolean() }),
  set_node_visibility: z.strictObject({ nodeIds, visible: z.boolean() }),
  transform_node: z.strictObject({
    nodeId,
    left: worldNumber.optional(),
    top: worldNumber.optional(),
    width: z.number().positive().max(WORLD_LIMIT).optional(),
    height: z.number().positive().max(WORLD_LIMIT).optional(),
    scaleX: z.number().min(-1e4).max(1e4).optional(),
    scaleY: z.number().min(-1e4).max(1e4).optional(),
    angle: z.number().finite().optional(),
    parentId: nodeId.nullable().optional(),
  }).refine(
    (v) => v.left !== undefined || v.top !== undefined || v.width !== undefined || v.height !== undefined || v.scaleX !== undefined || v.scaleY !== undefined || v.angle !== undefined || v.parentId !== undefined,
    { message: "give at least one transform field" },
  ),
  set_item_display: z.strictObject({ nodeId, display: CanvasDisplaySchema }),
  set_item_view: z.strictObject({
    nodeId,
    view: z.record(z.string().regex(VIEW_KEY_PATTERN, "view keys must start with view[A-Z]"), z.unknown())
      .refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= 32, { message: "give 1 to 32 view keys" }),
  }),
  detach_node: z.strictObject({ nodeId, embedded: z.record(z.string(), z.unknown()).nullable().optional() }),
  reorder_nodes: z.strictObject({ nodeIds, where: z.enum(["front", "back", "forward", "backward"]) }),
  resize_frame_preset: z.strictObject({
    frameId: nodeId,
    presetId: FramePresetIdSchema.optional(),
    width: frameSize.optional(),
    height: frameSize.optional(),
  }).refine(
    (v) => v.presetId !== undefined || (v.width !== undefined && v.height !== undefined),
    { message: "give presetId or both width and height" },
  ),
  update_storyboard_shot: z.strictObject({
    frameId: nodeId,
    ...ShotPatchSchema.shape,
  }).refine(
    (v) => v.shotCaption !== undefined || v.shotType !== undefined || v.shotCamera !== undefined || v.shotDurationS !== undefined || v.shotTransition !== undefined,
    { message: "give at least one shot field" },
  ),
  manage_live_panel: z.strictObject({
    action: z.enum(["pin", "update_state", "update_props", "remove", "list"]),
    panelId: nodeId.optional(),
    title: str(200).optional(),
    libraryId: GenPanelSourceFields.libraryId.optional(),
    version: GenPanelSourceFields.version.optional(),
    source: GenPanelSourceFields.source.optional(),
    artifactId: z.string().min(1).max(120).optional(),
    targetIds: GenPanelTargetIdsSchema.optional(),
    state: GenPanelStateSchema.optional(),
    props: z.record(z.string(), z.unknown()).optional(),
    x: worldNumber.optional(),
    y: worldNumber.optional(),
    width: z.number().positive().max(WORLD_LIMIT).optional(),
    height: z.number().positive().max(WORLD_LIMIT).optional(),
  }).superRefine((v, ctx) => {
    if (v.action === "pin") {
      if (!v.artifactId && !(v.libraryId && v.version !== undefined && v.source)) {
        ctx.addIssue({ code: "custom", path: ["source"], message: "pin requires artifactId or libraryId + version + source" });
      }
    } else if (v.action === "update_state") {
      if (!v.panelId) ctx.addIssue({ code: "custom", path: ["panelId"], message: "panelId is required for update_state" });
      if (!v.state) ctx.addIssue({ code: "custom", path: ["state"], message: "state is required for update_state" });
    } else if (v.action === "update_props") {
      if (!v.panelId) ctx.addIssue({ code: "custom", path: ["panelId"], message: "panelId is required for update_props" });
      if (!v.props) ctx.addIssue({ code: "custom", path: ["props"], message: "props is required for update_props" });
    } else if (v.action === "remove") {
      if (!v.panelId) ctx.addIssue({ code: "custom", path: ["panelId"], message: "panelId is required for remove" });
    }
  }),

  // UI Bridge
  ui_command: z.strictObject({ command: ClientCommandSchema }),

  // Web Research & Ingestion
  research_web: z.strictObject({
    query: trimStr(500),
    url: HttpUrlSchema.optional(),
    mode: z.enum(["search", "fetch", "images"]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  save_web_asset: z.strictObject({
    url: HttpUrlSchema,
    kind: z.enum(["image", "video", "link"]).optional(),
    title: trimStr(200).optional(),
    summary: z.string().trim().max(2000).nullable().optional(),
    tags: z.array(trimStr(60)).max(30).optional(),
    boardId: itemId.nullable().optional(),
    placeOnCanvas: z.boolean().optional(),
    canvasId: canvasId.optional(),
  }),

  // Declarative Chrome
  manage_chrome: z.strictObject({
    action: z.enum(["get", "upsert_tool", "remove_tool", "reorder_tools", "reset"]),
    tool: CanvasToolDefSchema.optional(),
    toolId: z.string().min(1).max(120).optional(),
    placement: CanvasToolPlacementSchema.optional(),
    order: z.array(z.string().min(1).max(120)).min(1).max(64).optional(),
  }).superRefine((v, ctx) => {
    if (v.action === "upsert_tool" && !v.tool) {
      ctx.addIssue({ code: "custom", path: ["tool"], message: "tool is required for upsert_tool" });
    } else if (v.action === "remove_tool" && !v.toolId) {
      ctx.addIssue({ code: "custom", path: ["toolId"], message: "toolId is required for remove_tool" });
    } else if (v.action === "reorder_tools" && !v.order?.length) {
      ctx.addIssue({ code: "custom", path: ["order"], message: "order is required for reorder_tools" });
    }
  }),

  // Interactive Widgets, Components & MP4->Component
  create_component: z.strictObject({
    title: trimStr(200),
    runtime: ComponentRuntimeSchema,
    code: z.string().min(1).max(COMPONENT_CODE_MAX),
    css: z.string().max(COMPONENT_CSS_MAX).optional(),
    propsSchema: z.record(z.string(), z.unknown()).optional(),
    defaultProps: z.record(z.string(), z.unknown()).optional(),
    sourceItemId: itemId.nullable().optional(),
    interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
    pinToCanvas: z.boolean().optional(),
    canvasId: canvasId.optional(),
    boardId: itemId.nullable().optional(),
  }),
  update_component: z.strictObject({
    artifactId: z.string().min(1).max(120),
    title: trimStr(200).optional(),
    runtime: ComponentRuntimeSchema.optional(),
    code: z.string().min(1).max(COMPONENT_CODE_MAX).optional(),
    css: z.string().max(COMPONENT_CSS_MAX).optional(),
    propsSchema: z.record(z.string(), z.unknown()).optional(),
    defaultProps: z.record(z.string(), z.unknown()).optional(),
    interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
  }).refine(
    (v) => v.title !== undefined || v.runtime !== undefined || v.code !== undefined || v.css !== undefined || v.propsSchema !== undefined || v.defaultProps !== undefined || v.interactionModel !== undefined,
    { message: "give at least one field to update" },
  ),
  video_to_component: z.strictObject({
    itemId,
    part,
    title: trimStr(200).optional(),
    runtime: ComponentRuntimeSchema.optional(),
    instructions: str(4000).optional(),
    startMs: z.number().int().min(0).max(86_400_000).optional(),
    endMs: z.number().int().min(1).max(86_400_000).optional(),
    sampleFrames: z.number().int().min(1).max(16).optional(),
    pinToCanvas: z.boolean().optional(),
    canvasId: canvasId.optional(),
  }).refine(
    (v) => v.startMs === undefined || v.endMs === undefined || v.endMs > v.startMs,
    { message: "endMs must be greater than startMs" },
  ),

  // Undo
  undo_run: z.strictObject({
    receiptId: z.string().min(1).max(120).optional(),
    runId: z.string().min(1).max(120).optional(),
  }).refine(
    (v) => v.receiptId !== undefined || v.runId !== undefined,
    { message: "give receiptId or runId" },
  ),
} as const;

export type WorkspaceAgentToolName = keyof typeof WORKSPACE_AGENT_TOOL_INPUTS;
export const WORKSPACE_AGENT_TOOLS: readonly WorkspaceAgentToolName[] = Object.keys(
  WORKSPACE_AGENT_TOOL_INPUTS,
) as WorkspaceAgentToolName[];

export const WORKSPACE_CANVAS_WRITE_TOOLS: readonly WorkspaceAgentToolName[] = [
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
];
