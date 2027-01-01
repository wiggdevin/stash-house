import { z } from "zod";
import { ItemKindSchema, ReferenceTypeSchema } from "./kinds";
import { SORT_METHODS } from "./library";
import { MediaRefSchema } from "./primitives";
import { MAKER_CANVAS_TOOLS, MAKER_TOOLS_PENDING, MAKER_TOOL_INPUTS } from "./maker/tools";
import { ClientCommandSchema, type ClientCommand, WORKSPACE_AGENT_TOOL_INPUTS, WORKSPACE_CANVAS_WRITE_TOOLS } from "./workspace-agent";
import { frameSize, itemId, nnInt, nodeId, part, posInt, str, trimStr } from "./maker/shared";
import { MOTION_LIMITS } from "./maker/motion";
import { RenderJobSchema } from "./maker/clip";
import { SITE_CLOSE_STOPS_MAX, SiteFrameViewSchema } from "./maker/site";
import { MakeIdSchema } from "./maker/makes";
import { TEXT_NODE_MAX } from "./maker/nodes";
import { PICKS_MAX, PickSchema } from "./maker/picks";
import { GenPanelSourceFields } from "./genui";
import { DESIGN_SKILL_NAMES } from "./design-skills";
import { WORLD_LIMIT } from "./canvas";
import { ConversationRefSchema, PickedRefsSchema } from "./agent-refs";
import { CARD_KINDS, CARD_LIMITS, CARD_ROWS_STORED_MAX, CardRowIdSchema } from "./canvas-card";
import { GROUP_NAME_MAX, ReferenceNoteSchema, ReferenceRoleSchema } from "./reference";
import { ResearchEventPayloadSchema, sanitizeResearchPayload } from "./agent-research";
import { ClientCommandOriginSchema } from "./agent-bridge";
import { GenAspectSchema, GenCanvasTargetSchema, GenEstimateRequestSchema, GenEstimateSchema, GenJobSchema, GenSourceSchema, GEN_OPTION_MAX, GEN_PROMPT_MAX, GEN_SIDE_MAX, GEN_SIDE_MIN } from "./generation";

const AgentProviderSchema = z.enum(["claude", "gpt", "gemini"]);
export type AgentProvider = z.infer<typeof AgentProviderSchema>;
export const AGENT_PROVIDER_LABELS: Record<AgentProvider, string> = { claude: "Claude", gpt: "GPT", gemini: "Gemini" };

export interface AgentModelEntry {
  readonly id: string;
  readonly label: string;
  readonly provider: AgentProvider;
  readonly runner: "claude-cli" | "codex-cli" | "agy-cli";
  readonly vision: boolean;
}

export const AGENT_MODEL_REGISTRY = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", provider: "claude", runner: "claude-cli", vision: true },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", provider: "claude", runner: "claude-cli", vision: true },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "gpt", runner: "codex-cli", vision: true },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon", provider: "gemini", runner: "agy-cli", vision: true },
] as const satisfies readonly AgentModelEntry[];

const AGENT_MODELS = AGENT_MODEL_REGISTRY.map((m) => m.id) as unknown as readonly [AgentModel, ...AgentModel[]];
export type AgentModel = (typeof AGENT_MODEL_REGISTRY)[number]["id"];
export const AgentModelSchema = z.enum(AGENT_MODELS);
/** Models the app no longer offers, and the one that took each one's place: saved chats and saved picks still name them. */
const RETIRED_AGENT_MODELS: ReadonlyMap<unknown, AgentModel> = new Map<unknown, AgentModel>([
  ["gpt-6.2-sol", "gpt-6.3-astra"], ["claude-opus-5-5", "claude-opus-5-6"], ["claude-sonnet-5-5", "claude-sonnet-5-6"],
]);
export const StoredAgentModelSchema = z.preprocess((v) => RETIRED_AGENT_MODELS.get(v) ?? v, AgentModelSchema);
export const AGENT_DEFAULT_MODEL: AgentModel = "claude-opus-5-6";
const AGENT_LIGHT_MODEL: AgentModel = "claude-sonnet-5-6";
const AgentModelChoiceSchema = z.enum(["default", "light", ...AGENT_MODELS]);
export type AgentModelChoice = z.infer<typeof AgentModelChoiceSchema>;
export const agentModelFor = (choice: AgentModelChoice | undefined): AgentModel =>
  choice === "light" ? AGENT_LIGHT_MODEL : !choice || choice === "default" ? AGENT_DEFAULT_MODEL : choice;
export const agentModelEntry = (id: AgentModel): AgentModelEntry => AGENT_MODEL_REGISTRY.find((m) => m.id === id)!;

const AgentModelInfoSchema = z.object({
  id: AgentModelSchema, label: z.string(), provider: AgentProviderSchema,
  runner: z.enum(["claude-cli", "codex-cli", "agy-cli"]), vision: z.boolean(),
  default: z.boolean(), available: z.boolean(), reason: z.string().nullable(),
});
export type AgentModelInfo = z.infer<typeof AgentModelInfoSchema>;
export const AgentModelsResponseSchema = z.object({ models: z.array(AgentModelInfoSchema) });

export const AGENT_MESSAGE_MAX = 100_000;
/** Images one chat message may carry. They are held briefly outside the library (see the web app's ephemeral store). */
export const AGENT_ATTACHMENTS_MAX = 4;
/** An attachment handle: random, unguessable, bound to its uploader. Never shown to the model. */
export const AgentAttachmentHandleSchema = z.string().regex(/^ia_[0-9a-f]{48}$/);
export const AGENT_MAX_GENERATIONS_PER_RUN = 4;
export const AGENT_MAX_REMOVALS_PER_RUN = 20;
export const CANVAS_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const convId = z.string().regex(/^c_[0-9a-f]{32}$/);

export const AgentScopeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("canvas"), canvasId: z.string().regex(CANVAS_ID_PATTERN) }),
  z.strictObject({ type: z.literal("library") }),
]);
export type AgentScope = z.infer<typeof AgentScopeSchema>;
export const scopeKey = (s: AgentScope): string => (s.type === "canvas" ? `canvas:${s.canvasId}` : "library");
export function parseScopeKey(key: string): AgentScope | null {
  if (key === "library") return { type: "library" };
  const m = /^canvas:(.+)$/.exec(key);
  return m && CANVAS_ID_PATTERN.test(m[1]!) ? { type: "canvas", canvasId: m[1]! } : null;
}

export const MARK_LAYER_LIMIT = 16;
export const CANVAS_ANNOTATIONS_MAX = 12;

export const CanvasAnnotationSchema = z.strictObject({
  index: posInt,
  note: trimStr(1000),
  kind: z.enum(["point", "box"]),
  world: z.strictObject({
    x: z.number().finite(),
    y: z.number().finite(),
    w: z.number().positive().optional(),
    h: z.number().positive().optional(),
  }),
  frameId: nodeId.optional(),
  frameName: str(200).optional(),
  makeType: str(40).optional(),
  makeId: MakeIdSchema.optional(),
  local: z.strictObject({
    x: nnInt,
    y: nnInt,
    w: posInt.optional(),
    h: posInt.optional(),
    frameWidth: frameSize,
    frameHeight: frameSize,
  }).optional(),
  nodeIds: z.array(nodeId).max(MARK_LAYER_LIMIT).optional(),
  layerIds: z.array(nodeId).max(MARK_LAYER_LIMIT).optional(),
  targetLabel: str(200).optional(),
}).superRefine((a, ctx) => {
  if (a.kind === "box") {
    if (a.world.w === undefined || a.world.h === undefined) {
      ctx.addIssue({ code: "custom", path: ["world"], message: "box annotation requires world.w and world.h" });
    }
    if (a.local) {
      if (a.local.w === undefined || a.local.h === undefined) {
        ctx.addIssue({ code: "custom", path: ["local"], message: "box annotation requires local.w and local.h" });
      } else if (a.local.x + a.local.w > a.local.frameWidth || a.local.y + a.local.h > a.local.frameHeight) {
        ctx.addIssue({ code: "custom", path: ["local"], message: "local box must fit inside frame bounds" });
      }
    }
  } else {
    if (a.world.w !== undefined || a.world.h !== undefined) {
      ctx.addIssue({ code: "custom", path: ["world"], message: "point annotation must not include world.w or world.h" });
    }
    if (a.local) {
      if (a.local.w !== undefined || a.local.h !== undefined) {
        ctx.addIssue({ code: "custom", path: ["local"], message: "point annotation must not include local.w or local.h" });
      }
      if (a.local.x >= a.local.frameWidth || a.local.y >= a.local.frameHeight) {
        ctx.addIssue({ code: "custom", path: ["local"], message: "local point must fit inside frame bounds" });
      }
    }
  }
});
export type CanvasAnnotation = z.infer<typeof CanvasAnnotationSchema>;

export const AgentContextSchema = z.strictObject({
  surface: z.enum(["canvas", "library", "item"]),
  selectedNodeIds: z.array(nodeId).max(200).default([]),
  selectedSaveIds: z.array(itemId).max(200).optional(),
  itemIds: z.array(itemId).max(200).default([]),
  viewport: z.strictObject({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive() }).nullable().optional(),
  visible: z.strictObject({
    x: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT), y: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
    width: z.number().positive().max(WORLD_LIMIT), height: z.number().positive().max(WORLD_LIMIT),
  }).refine((r) => r.x + r.width <= WORLD_LIMIT && r.y + r.height <= WORLD_LIMIT, { message: "visible band is outside the world" }).nullable().optional(),
  boardId: itemId.nullable().optional(),
  picks: z.array(PickSchema).max(PICKS_MAX).optional(),
  siteSelection: z.strictObject({
    makeId: MakeIdSchema, rev: posInt, page: z.string().min(1).max(120),
    stashId: nodeId.optional(), tag: z.string().min(1).max(20), text: str(500),
    device: z.enum(["desktop", "tablet", "phone"]).optional(),
    section: z.string().min(1).max(60).optional(),
    shared: z.enum(["header", "footer"]).optional(),
    region: z.strictObject({
      x: z.number().int().min(0), y: z.number().int().min(0), width: posInt, height: posInt,
      viewportWidth: posInt, viewportHeight: posInt, scrollY: z.number().int().min(0),
      sections: z.array(z.string().min(1).max(60)).max(20),
      shared: z.array(z.enum(["header", "footer"])).max(2).optional(),
      elements: z.array(z.strictObject({
        stashId: nodeId, tag: z.string().min(1).max(20), text: str(120),
        section: z.string().min(1).max(60).nullable().optional(),
      })).max(16),
    }).optional(),
  }).optional(),
  siteStart: z.strictObject({ frameId: nodeId, makeId: MakeIdSchema.nullable() }).optional(),
  route: z.string().max(300).optional(),
  activeCanvasId: z.string().max(120).optional(),
  activeMakeId: z.string().max(120).optional(),
  query: z.strictObject({
    q: z.string().max(300).optional(),
    tab: z.string().max(80).optional(),
    type: z.string().max(80).optional(),
    kinds: z.array(z.string().max(40)).max(20).optional(),
    sources: z.array(z.string().max(80)).max(20).optional(),
    colors: z.array(z.string().max(40)).max(20).optional(),
    sort: z.string().max(40).optional(),
    match: z.string().max(40).optional(),
    favorite: z.boolean().optional(),
  }).optional(),
  visibleItemIds: z.array(z.string().max(120)).max(200).optional(),
  activeModal: z.strictObject({ kind: z.string().max(40), id: z.string().max(120).optional() }).optional(),
  inspector: z.strictObject({ open: z.boolean(), targetId: z.string().max(120).optional() }).optional(),
  revision: z.number().int().nonnegative().optional(),
  annotations: z.array(CanvasAnnotationSchema).min(1).max(CANVAS_ANNOTATIONS_MAX)
    .refine((arr) => new Set(arr.map((a) => a.index)).size === arr.length, "annotation indices must be unique")
    .optional(),
});
export type AgentContext = z.infer<typeof AgentContextSchema>;
export { ClientCommandSchema, type ClientCommand };

const markPos = { frameId: nodeId, width: frameSize, height: frameSize, x: nnInt, y: nnInt };

export const ChatRequestSchema = z.strictObject({
  conversationId: convId.nullable().optional(), scope: AgentScopeSchema,
  // Empty only when the message carries attachments (checked below).
  message: z.string().trim().max(AGENT_MESSAGE_MAX), context: AgentContextSchema,
  attachments: z.array(AgentAttachmentHandleSchema).min(1).max(AGENT_ATTACHMENTS_MAX).optional(),
  mark: z.discriminatedUnion("kind", [
    z.strictObject({ ...markPos, kind: z.literal("point").optional(), layerId: nodeId.optional() }),
    z.strictObject({ ...markPos, kind: z.literal("box"), w: posInt, h: posInt, layerIds: z.array(nodeId).max(MARK_LAYER_LIMIT) }),
  ]).optional(),
  model: AgentModelChoiceSchema.optional(), allowGeneration: z.boolean().optional(),
  autonomous: z.boolean().optional(),
  pickedRefs: PickedRefsSchema.optional(), parallel: z.boolean().optional(),
}).superRefine((r, ctx) => {
  if (!r.message && !r.attachments?.length) ctx.addIssue({ code: "too_small", minimum: 1, origin: "string", inclusive: true, path: ["message"], message: "Too small: expected string to have >=1 characters" });
  if (r.attachments && new Set(r.attachments).size !== r.attachments.length) ctx.addIssue({ code: "custom", path: ["attachments"], message: "the same image is attached twice" });
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

const nodeIds = z.array(nodeId).min(1).max(100);
const worldNumber = z.number().min(-1_000_000).max(1_000_000);
const at = { x: worldNumber.optional(), y: worldNumber.optional() };
const genSide = z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX).optional();
const genImgBase = {
  prompt: trimStr(GEN_PROMPT_MAX), model: str(100).optional(),
  resolution: trimStr(GEN_OPTION_MAX).optional(), quality: trimStr(GEN_OPTION_MAX).optional(),
  width: genSide, height: genSide, place: z.boolean().optional(), ...at,
};

export const MotionWindowSchema = z.strictObject({
  startMs: z.number().int().min(0).max(86_400_000), endMs: z.number().int().min(1).max(86_400_000),
}).refine(({ startMs, endMs }) => endMs > startMs, "motion window must have positive length");
export type MotionWindow = z.infer<typeof MotionWindowSchema>;

/** Most screens a long picture is cut into, and the ones a closer look asks for (counted from 1, like a site's stops). */
export const PICTURE_STOPS_MAX = 200;
export const PictureStopsSchema = z.array(z.number().int().min(1).max(PICTURE_STOPS_MAX)).min(1).max(SITE_CLOSE_STOPS_MAX);
/** One item to look at. The view_items tool and the view route both read it, so they refuse the same requests. */
export const ViewItemSchema = z.strictObject({ itemId, part, motion: MotionWindowSchema.optional(), stops: PictureStopsSchema.optional() })
  .refine((v) => !v.stops || !v.motion, "stops is for a long picture and motion for a clip, so give one of them");

export const FRAME_MOTION_MAX_TILES = 9;
export const FrameTimesMsSchema = z.array(z.number().int().min(0).lt(MOTION_LIMITS.maxDurationS * 1000)).min(1).max(FRAME_MOTION_MAX_TILES);
export const APP_GUIDE_TOPICS = [
  "save-from-web", "agent-connect", "chat-models", "parallel-runs", "design-loop", "chat-history", "site-sizes",
  "widgets", "toolbar-chrome", "web-research", "undo-receipts", "ui-follow",
  "chat-controls", "selecting",
] as const;
export type AppGuideTopic = (typeof APP_GUIDE_TOPICS)[number];

export const AGENT_TOOL_INPUTS = {
  search_library: z.strictObject({
    q: str(200).optional(), kind: ItemKindSchema.optional(), board: itemId.optional(),
    type: ReferenceTypeSchema.optional(),
    kinds: z.array(ItemKindSchema).max(13).optional(),
    sources: z.array(trimStr(80)).max(20).optional(),
    colors: z.array(trimStr(40)).max(20).optional(),
    tab: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
    sort: z.enum(SORT_METHODS).optional(),
    match: z.enum(["all", "any"]).optional(),
    favorite: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().regex(/^\d{1,6}$/).optional(), similarTo: itemId.optional(),
  }).superRefine((v, ctx) => {
    if (v.similarTo === undefined) return;
    for (const key of ["q", "kind", "kinds", "type", "sources", "colors", "tab", "sort", "match", "board", "favorite", "cursor"] as const)
      if (v[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `similarTo combines only with limit; remove ${key}` });
  }),
  get_item: z.strictObject({ itemId, includeDoc: z.boolean().optional(), docFrom: z.number().int().min(0).max(100_000_000).optional() }),
  list_boards: z.strictObject({}),
  get_canvas: z.strictObject({
    canvasId: z.string().regex(CANVAS_ID_PATTERN).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  get_selection: z.strictObject({ offset: z.number().int().min(0).max(1000).optional() }),
  place_item: z.strictObject({ itemId, part, ...at, display: z.enum(["card", "sheet"]).optional(), parentId: str(100).nullable().optional() }),
  move_nodes: z.strictObject({ nodeIds, dx: worldNumber, dy: worldNumber }),
  resize_node: z.strictObject({ nodeId, width: z.number().positive().max(100_000), height: z.number().positive().max(100_000) }),
  explode_node: z.strictObject({ nodeId }),
  create_section: z.strictObject({ name: trimStr(GROUP_NAME_MAX), nodeIds: z.array(nodeId).max(100).optional(), ...at }),
  get_reference: z.strictObject({ nodeId }),
  get_canvas_history: z.strictObject({ threadId: convId.optional() }),
  get_app_guide: z.strictObject({ topic: z.enum(APP_GUIDE_TOPICS).optional() }),
  get_design_skill: z.strictObject({ skill: z.enum(DESIGN_SKILL_NAMES, { error: `there is no design skill by that name. Pick one of: ${DESIGN_SKILL_NAMES.join(", ")}` }) }),
  set_reference: z.strictObject({ nodeId, note: ReferenceNoteSchema.nullable().optional(), role: ReferenceRoleSchema.nullable().optional() }),
  update_section: z.strictObject({ sectionId: nodeId, name: trimStr(GROUP_NAME_MAX).optional(), addNodeIds: nodeIds.optional(), removeNodeIds: nodeIds.optional() }),
  remove_nodes: z.strictObject({ nodeIds }),
  estimate_generation: z.strictObject({
    mode: z.enum(["generate", "remix"]), prompt: trimStr(GEN_PROMPT_MAX),
    sources: z.array(GenSourceSchema).max(4).optional(), model: str(100).optional(),
    resolution: trimStr(GEN_OPTION_MAX).optional(), quality: trimStr(GEN_OPTION_MAX).optional(),
    aspect: GenAspectSchema.optional(), frameId: nodeId.optional(), loose: z.boolean().optional(),
  }),
  generate_image: z.strictObject({ ...genImgBase, sources: z.array(GenSourceSchema).max(4).optional() }),
  remix_image: z.strictObject({ ...genImgBase, sources: z.array(GenSourceSchema).min(1).max(4) }),
  view_items: z.strictObject({
    items: z.array(ViewItemSchema).min(1).max(6).optional(),
    attachments: z.array(z.number().int().min(1).max(AGENT_ATTACHMENTS_MAX)).min(1).max(AGENT_ATTACHMENTS_MAX).optional(),
  }),
  view_frame: z.strictObject({
    frameIds: z.array(nodeId).min(1).max(3).optional(), site: SiteFrameViewSchema.optional(), timesMs: FrameTimesMsSchema.optional(),
  }).refine((v) => !v.site || (!v.timesMs && v.frameIds?.length === 1), "give one site frame without timesMs")
    .refine(({ frameIds, timesMs }) => !timesMs || frameIds?.length === 1, "give exactly one frameId when sampling motion"),
  get_board: z.strictObject({ boardId: itemId, cursor: str(200).optional(), limit: z.number().int().min(1).max(50).optional() }),
  get_generation: z.strictObject({ jobId: z.string().regex(/^g_[0-9a-f]{32}$/) }),
  set_text: z.strictObject({ nodeId, text: z.string().min(1).max(TEXT_NODE_MAX) }),
  replace_image: z.strictObject({ nodeId, itemId, part }),
  add_card: z.strictObject({
    cardKind: z.enum(CARD_KINDS), title: str(CARD_LIMITS.title).optional(), body: str(CARD_LIMITS.body).optional(),
    rows: z.array(z.strictObject({ text: str(CARD_LIMITS.rowText), done: z.boolean().optional() })).max(CARD_LIMITS.rows).optional(),
    ...at, parentId: nodeId.nullable().optional(),
  }),
  update_card: z.strictObject({ nodeId, title: str(CARD_LIMITS.title).optional(), body: str(CARD_LIMITS.body).optional() }),
  set_card_row: z.strictObject({ nodeId, rowId: CardRowIdSchema, done: z.boolean().optional(), text: str(CARD_LIMITS.rowText).optional() }),
  add_card_row: z.strictObject({ nodeId, text: str(CARD_LIMITS.rowText), done: z.boolean().optional() }),
  remove_card_row: z.strictObject({ nodeId, rowId: CardRowIdSchema }),
  get_card: z.strictObject({ nodeId, offset: z.number().int().min(0).max(CARD_ROWS_STORED_MAX).optional(), limit: z.number().int().min(1).max(50).optional() }),
  ...MAKER_TOOL_INPUTS,
  ...WORKSPACE_AGENT_TOOL_INPUTS,
} as const;

export type AgentToolName = keyof typeof AGENT_TOOL_INPUTS;
export const AGENT_TOOL_NAMES = Object.keys(AGENT_TOOL_INPUTS) as AgentToolName[];
export const AgentToolNameSchema = z.enum(AGENT_TOOL_NAMES as [AgentToolName, ...AgentToolName[]]);
export type AgentToolInput<N extends AgentToolName> = z.infer<(typeof AGENT_TOOL_INPUTS)[N]>;
export const AGENT_TOOLS_PENDING: readonly AgentToolName[] = MAKER_TOOLS_PENDING;
export const AGENT_ACTIVE_TOOL_NAMES: readonly AgentToolName[] = AGENT_TOOL_NAMES.filter((n) => !AGENT_TOOLS_PENDING.includes(n));

export const CANVAS_WRITE_TOOLS: readonly AgentToolName[] = [
  "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "update_section", "set_reference",
  "remove_nodes", "set_text", "replace_image", "add_card", "update_card", "set_card_row", "add_card_row", "remove_card_row",
  ...MAKER_CANVAS_TOOLS,
  ...WORKSPACE_CANVAS_WRITE_TOOLS,
];
export const CANVAS_READ_TOOLS: readonly AgentToolName[] = ["get_canvas", "get_card", "get_reference", "view_frame", "get_canvas_history"];
export const FENCED_RUN_TOOLS: readonly AgentToolName[] = [
  "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
  "view_items", "view_frame", "set_text", "set_style",
];
export const SPENDING_TOOLS: readonly AgentToolName[] = ["generate_image", "remix_image"];
export const AGENT_MCP_NAME = "stash";
export const agentToolFullName = (n: AgentToolName) => `mcp__${AGENT_MCP_NAME}__${n}`;

export const SCOPE_FRAMES_MAX = 8;
const AgentFocusScopeSchema = z.object({
  frames: z.array(z.object({ id: str(100), name: str(200), makeType: str(40), layers: nnInt })).max(SCOPE_FRAMES_MAX),
  frameCount: nnInt, via: z.enum(["selected", "child", "panel"]).nullable(), others: nnInt, inside: nnInt.optional(),
});
export type AgentFocusScope = z.infer<typeof AgentFocusScopeSchema>;

export const AgentInspirationSchema = z.object({
  source: z.enum(["selection", "canvas", "board", "items", "none"]), count: nnInt, total: nnInt,
  boardId: z.string().nullable().optional(), boardTitle: z.string().nullable().optional(), scope: AgentFocusScopeSchema.optional(),
});
export type AgentInspiration = z.infer<typeof AgentInspirationSchema>;

export const TOOL_RESULT_ITEMS_MAX = 24;
export const TOOL_RESULT_TITLE_MAX = 200;
export const ToolResultItemSchema = z.strictObject({
  itemId, title: str(TOOL_RESULT_TITLE_MAX), cover: MediaRefSchema.nullable(), nodeIds: z.array(itemId).max(8).optional(),
});
export type ToolResultItem = z.infer<typeof ToolResultItemSchema>;

export const MotionRenderRefSchema = z.strictObject({ makeId: MakeIdSchema, jobId: RenderJobSchema.shape.id });
export type MotionRenderRef = z.infer<typeof MotionRenderRefSchema>;

export const ChatOutcomeFields = {
  toolCalls: nnInt.optional(), toolErrors: nnInt.optional(), failedTools: z.array(z.string()).optional(),
};

export const ChatEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), conversationId: z.string(), runId: z.string(), model: StoredAgentModelSchema, provider: AgentProviderSchema.optional(), inspiration: AgentInspirationSchema.optional(), /** The design skills this reply works from. */ skills: z.array(z.string().max(40)).max(8).optional() }),
  z.object({ type: z.literal("tools"), tools: z.array(z.string()) }),
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: AgentToolNameSchema, input: z.unknown() }),
  z.object({
    type: z.literal("tool_result"), callId: z.string(), name: AgentToolNameSchema, ok: z.boolean(),
    summary: z.string(), error: z.string().nullable(),
    items: z.array(ToolResultItemSchema).max(TOOL_RESULT_ITEMS_MAX).optional(), motionRender: MotionRenderRefSchema.optional(),
    /** It changed the canvas in a way no undo receipt will hold, so an earlier run is no longer the newest change. */
    noUndo: z.literal(true).optional(),
    /**
     * Structured results of a successful research_web call (writers: ResearchToolPayloadSchema). Tolerant on read: a
     * malformed payload parses as absent, and so does one on any other result (a failed call, another tool), live
     * exactly as on replay (readStoredEvents).
     */
    research: ResearchEventPayloadSchema,
  }).transform((e) => {
    if (e.research === undefined || (e.name === "research_web" && e.ok)) return e;
    const { research: _dropped, ...rest } = e;
    return rest as typeof e;
  }),
  z.object({ type: z.literal("estimate"), callId: z.string(), started: z.literal(true).optional(), estimate: GenEstimateSchema, request: GenEstimateRequestSchema.optional(), frameRequest: GenEstimateRequestSchema.optional() }),
  z.object({ type: z.literal("generation"), job: GenJobSchema }),
  z.object({ type: z.literal("panel"), ...GenPanelSourceFields }),
  z.object({ type: z.literal("done"), ...ChatOutcomeFields, conversationId: z.string(), answer: z.string() }),
  z.object({
    type: z.literal("error"), message: z.string(), runId: z.string().optional(), conversationId: z.string().optional(),
    startedAt: z.iso.datetime().optional(),
    code: z.enum(["busy", "bad_input", "not_found", "tool_violation", "agent_error", "timeout", "stopped", "spawn_failed", "too_large"]).nullable(),
    reason: z.enum(["idle", "ceiling"]).optional(),
  }),
  z.object({ type: z.literal("tool_other"), callId: z.string(), name: z.string().min(1).max(64), phase: z.enum(["call", "result"]), ok: z.boolean().optional(), summary: str(200).optional() }),
  // origin, issuedAt and expiresInMs are optional so events stored before them still parse; a tab refuses a command
  // past issuedAt + expiresInMs, or one whose origin is not the workspace (and canvas) it shows.
  z.strictObject({
    type: z.literal("client_command"), commandId: z.string(), command: ClientCommandSchema,
    origin: ClientCommandOriginSchema.optional(), expiresInMs: z.number().int().min(1).max(120_000).optional(), issuedAt: z.iso.datetime().optional(),
  }),
  z.strictObject({ type: z.literal("receipt"), receiptId: z.string(), summary: z.string(), undoable: z.boolean(), changeCount: z.number().int().nonnegative(), undone: z.literal(true).optional(), canvas: z.string().max(64).optional() }),
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;

const UnknownToolEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: z.string().min(1), input: z.unknown() }),
  z.object({ type: z.literal("tool_result"), callId: z.string(), name: z.string().min(1), ok: z.boolean(), summary: z.string(), error: z.string().nullable(), items: z.unknown().optional() }),
]);

export function readStoredEvents(raw: unknown): ChatEvent[] {
  return z.array(z.unknown()).parse(raw).map((item) => {
    const o = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    if (o && (o.type === "tool_call" || o.type === "tool_result") && typeof o.name === "string" && !(AGENT_TOOL_NAMES as readonly string[]).includes(o.name)) {
      const e = UnknownToolEventSchema.parse(o);
      return ChatEventSchema.parse({
        type: "tool_other", callId: e.callId, name: e.name.slice(0, 64),
        ...(e.type === "tool_call" ? { phase: "call" } : { phase: "result", ok: e.ok, summary: e.summary.slice(0, 200) }),
      });
    }
    if (o && o.type === "tool_result" && "research" in o) {
      // Stored research is replayed best effort: invalid rows are dropped, and a payload that cannot ride is removed,
      // so one bad row never makes a whole conversation unreadable.
      const { research, ...rest } = o;
      const payload = o.name === "research_web" && o.ok === true ? sanitizeResearchPayload(research) : null;
      return ChatEventSchema.parse(payload ? { ...rest, research: payload } : rest);
    }
    return ChatEventSchema.parse(item);
  });
}

export const ConversationSchema = z.object({ id: convId, scope: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string() });
export type Conversation = z.infer<typeof ConversationSchema>;
export const ChatMessageSchema = z.object({
  id: z.string(), conversationId: z.string(), role: z.enum(["user", "assistant"]), text: z.string(),
  events: z.array(ChatEventSchema), context: AgentContextSchema.nullable(), createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export const ConversationsResponseSchema = z.object({ conversations: z.array(ConversationSchema) });
export const ConversationResponseSchema = z.object({
  conversation: ConversationSchema, messages: z.array(ChatMessageSchema), refs: z.array(ConversationRefSchema).optional(),
});
export { GenCanvasTargetSchema };
