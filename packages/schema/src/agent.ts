import { z } from "zod";
import { ItemKindSchema } from "./kinds";
import { MediaRefSchema } from "./primitives";
import { MAKER_CANVAS_TOOLS, MAKER_TOOLS_PENDING, MAKER_TOOL_INPUTS } from "./maker/tools";
import { frameSize, nodeId } from "./maker/shared";
import { MOTION_LIMITS } from "./maker/motion";
import { RenderJobSchema } from "./maker/clip";
import { SiteFrameViewSchema } from "./maker/site";
import { MakeIdSchema } from "./maker/makes";
import { TEXT_NODE_MAX } from "./maker/nodes";
import { PICKS_MAX, PickSchema } from "./maker/picks";
import { GenPanelSourceFields } from "./genui";
import { WORLD_LIMIT } from "./canvas";
import { ConversationRefSchema, PickedRefsSchema } from "./agent-refs";
import { CARD_KINDS, CARD_LIMITS, CARD_ROWS_STORED_MAX, CardRowIdSchema } from "./canvas-card";
import { GROUP_NAME_MAX, ReferenceNoteSchema, ReferenceRoleSchema } from "./reference";
import { GenCanvasTargetSchema, GenEstimateRequestSchema, GenEstimateSchema, GenJobSchema, GenSourceSchema, GEN_OPTION_MAX, GEN_PROMPT_MAX, GEN_SIDE_MAX, GEN_SIDE_MIN } from "./generation";

/**
 * Agent layer: chat API, events, tool inputs and conversations (contract: docs/CONTRACT.md "Agent layer").
 * The LLM is Claude through the user's subscription only (`claude -p`, as morphic-studio-clone copilot.ts does).
 * Everything the agent reads from the library or the canvas is untrusted data, never instructions.
 */

/**
 * Chat models the user can pick, all on his subscriptions (no billed API keys, contract "Agent layer: models"):
 *   claude  -> `claude -p` (Claude Max login)
 *   gpt     -> `codex exec --json` (ChatGPT/Codex login, priority tier), tools from the stash MCP server only
 *   gemini  -> `agy` stream-json (Antigravity/Ultra login), tools from the stash MCP server only
 * The proxies on :11456/:11458 cannot run a tool loop (proved 2026-12-07), so GPT and Gemini run their own CLIs.
 */
export const AGENT_PROVIDERS = ["claude", "gpt", "gemini"] as const;
export const AgentProviderSchema = z.enum(AGENT_PROVIDERS);
export type AgentProvider = z.infer<typeof AgentProviderSchema>;
export const AGENT_PROVIDER_LABELS: Record<AgentProvider, string> = { claude: "Claude", gpt: "GPT", gemini: "Gemini" };

export interface AgentModelEntry {
  /** Stored and sent id; also the CLI's --model value. */
  readonly id: string;
  readonly label: string;
  readonly provider: AgentProvider;
  /** The CLI that runs it. */
  readonly runner: "claude-cli" | "codex-cli" | "agy-cli";
  /** Sees images returned by view_items. */
  readonly vision: boolean;
}

export const AGENT_MODEL_REGISTRY = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "claude", runner: "claude-cli", vision: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "claude", runner: "claude-cli", vision: true },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "gpt", runner: "codex-cli", vision: true },
  // The agy driver restricts image reads to verified results of this run's view tools.
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon", provider: "gemini", runner: "agy-cli", vision: true },
] as const satisfies readonly AgentModelEntry[];

export const AGENT_MODELS = AGENT_MODEL_REGISTRY.map((m) => m.id) as unknown as readonly [AgentModel, ...AgentModel[]];
export type AgentModel = (typeof AGENT_MODEL_REGISTRY)[number]["id"];
export const AgentModelSchema = z.enum(AGENT_MODELS);
/** Read compatibility only. Requests and the model picker accept registry ids only. */
export const StoredAgentModelSchema = z.preprocess(
  value => value === "gpt-6.2-sol" ? "gpt-6.3-astra" : value,
  AgentModelSchema,
);
export const AGENT_DEFAULT_MODEL: AgentModel = "claude-opus-5-5";
export const AGENT_LIGHT_MODEL: AgentModel = "claude-sonnet-5-5";
/** Request field: a registry id, or the older `default` (Opus) and `light` (Sonnet). */
export const AgentModelChoiceSchema = z.enum(["default", "light", ...AGENT_MODELS]);
export type AgentModelChoice = z.infer<typeof AgentModelChoiceSchema>;
export const agentModelFor = (choice: AgentModelChoice | undefined): AgentModel =>
  choice === "light" ? AGENT_LIGHT_MODEL : !choice || choice === "default" ? AGENT_DEFAULT_MODEL : choice;
export const agentModelEntry = (id: AgentModel): AgentModelEntry => AGENT_MODEL_REGISTRY.find((m) => m.id === id)!;

/** GET /api/agent/models: the registry with a live availability check per provider. */
export const AgentModelInfoSchema = z.object({
  id: AgentModelSchema,
  label: z.string(),
  provider: AgentProviderSchema,
  runner: z.enum(["claude-cli", "codex-cli", "agy-cli"]),
  vision: z.boolean(),
  default: z.boolean(),
  available: z.boolean(),
  /** Why it cannot run now (CLI missing, not signed in); null when available. */
  reason: z.string().nullable(),
});
export type AgentModelInfo = z.infer<typeof AgentModelInfoSchema>;
export const AgentModelsResponseSchema = z.object({ models: z.array(AgentModelInfoSchema) });

export const AGENT_MESSAGE_MAX = 100_000;
/** Generations one chat run may start, and only with allowGeneration (mock provider: always allowed). */
export const AGENT_MAX_GENERATIONS_PER_RUN = 4;
/** Canvas nodes one run may remove (its own nodes only). */
export const AGENT_MAX_REMOVALS_PER_RUN = 20;

export const CANVAS_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A conversation belongs to one canvas or to the library. Stored key: `canvas:<id>` or `library`. */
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

/**
 * What the user sees right now. The browser sends it with every message: canvas selection is React state, so a server
 * peer cannot read it. The server checks node ids against the doc and item ids against the catalog, and drops the rest.
 */
export const AgentContextSchema = z.strictObject({
  surface: z.enum(["canvas", "library", "item"]),
  selectedNodeIds: z.array(z.string().min(1).max(100)).max(200).default([]),
  /** Library grid selection, the open item page, or the items behind the selected canvas nodes. */
  itemIds: z.array(z.string().min(1).max(200)).max(200).default([]),
  viewport: z.strictObject({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive() }).nullable().optional(),
  /** World rectangle the person can see clear of the open dock and the pinned column (slice 2G); place_item with no position lands in it. */
  visible: z
    .strictObject({
      x: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
      y: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
      width: z.number().positive().max(WORLD_LIMIT),
      height: z.number().positive().max(WORLD_LIMIT),
    })
    // The far edges stay in the world too, so a band never places a node past WORLD_LIMIT (review 2z W8).
    .refine((r) => r.x + r.width <= WORLD_LIMIT && r.y + r.height <= WORLD_LIMIT, { message: "visible band is outside the world" })
    .nullable()
    .optional(),
  boardId: z.string().min(1).max(200).nullable().optional(),
  /** Tray v2 picks with their role (background or component); the server checks each item id like itemIds. */
  picks: z.array(PickSchema).max(PICKS_MAX).optional(),
  /** The site element the user clicked in a site preview: what edit_site needs to change it. Its text is page data. */
  siteSelection: z
    .strictObject({
      makeId: MakeIdSchema,
      rev: z.number().int().min(1),
      page: z.string().min(1).max(120),
      stashId: z.string().min(1).max(100),
      tag: z.string().min(1).max(20),
      text: z.string().max(500),
    })
    .optional(),
  /**
   * A start from a site frame's start card (S2a): the one frame to build into, and what "empty" meant at send (no
   * layers, unlocked, and no make or this rev-0 draft make). build_site checks it against the document and refuses
   * when it changed; it never builds a start anywhere else.
   */
  siteStart: z.strictObject({ frameId: z.string().min(1).max(100), makeId: MakeIdSchema.nullable() }).optional(),
});
export type AgentContext = z.infer<typeof AgentContextSchema>;

export const MARK_LAYER_LIMIT = 16;
const markPosition = {
  frameId: nodeId, width: frameSize, height: frameSize,
  x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
};

/** POST /api/agent/chat. The response is NDJSON, one ChatEvent per line. */
export const ChatRequestSchema = z.strictObject({
  /** null or absent starts a new conversation in `scope`. */
  conversationId: z.string().regex(/^c_[0-9a-f]{32}$/).nullable().optional(),
  scope: AgentScopeSchema,
  message: z.string().trim().min(1).max(AGENT_MESSAGE_MAX),
  context: AgentContextSchema,
  /** One turn only. Never part of stored context, selection or tool authority. */
  mark: z.discriminatedUnion("kind", [
    // A missing discriminator is the original point wire format.
    z.strictObject({ ...markPosition, kind: z.literal("point").optional(), layerId: nodeId.optional() }),
    z.strictObject({
      ...markPosition, kind: z.literal("box"), w: z.number().int().positive(), h: z.number().int().positive(),
      layerIds: z.array(nodeId).max(MARK_LAYER_LIMIT),
    }),
  ]).optional(),
  /** A registry model id (or legacy default/light). Checked here; a model whose CLI is unavailable is refused at run time. */
  model: AgentModelChoiceSchema.optional(),
  /** Lets this run start paid generations (at most AGENT_MAX_GENERATIONS_PER_RUN, inside the daily cap). Off by default. */
  allowGeneration: z.boolean().optional(),
  /**
   * Conversation reference numbers the user ticked (agent-refs.ts). The server resolves each against this conversation's
   * map and refuses the request when one is unknown, pending or failed; the items then count as selected items.
   */
  pickedRefs: PickedRefsSchema.optional(),
  /**
   * Ask for a fenced run (M17): the selection must be exactly one ad or motion frame. A fenced run may run beside one
   * other fenced run on another frame of the same canvas; it reads, and writes only set_text and set_style on direct
   * unlocked layers of that frame. Absent: a broad run, alone in its scope as before. Never stored.
   */
  parallel: z.boolean().optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

// ---------------------------------------------------------------------------
// Tools: names and input schemas. The MCP server (@stash/agent) registers exactly these.
// ---------------------------------------------------------------------------

const id = z.string().min(1).max(200);
const nodeIds = z.array(z.string().min(1).max(100)).min(1).max(100);
/** Canvas positions and moves the agent may ask for (world units); far past any real canvas, well inside WORLD_LIMIT. */
const AGENT_WORLD_MAX = 1_000_000;
const worldNumber = z.number().min(-AGENT_WORLD_MAX).max(AGENT_WORLD_MAX);
const at = { x: worldNumber.optional(), y: worldNumber.optional() };

export const MotionWindowSchema = z.strictObject({
  startMs: z.number().int().min(0).max(86_400_000),
  endMs: z.number().int().min(1).max(86_400_000),
}).refine(({ startMs, endMs }) => endMs > startMs, "motion window must have positive length");
export type MotionWindow = z.infer<typeof MotionWindowSchema>;

/** One rendered motion frame, sampled at whole milliseconds before the end of its timeline. */
export const FRAME_MOTION_MAX_TILES = 9;
export const FrameTimesMsSchema = z.array(z.number().int().min(0).lt(MOTION_LIMITS.maxDurationS * 1000)).min(1).max(FRAME_MOTION_MAX_TILES);

/** get_app_guide topics (the text is packages/agent/src/app-guide.ts). */
export const APP_GUIDE_TOPICS = ["save-from-web", "agent-connect", "chat-models", "parallel-runs", "design-loop", "chat-history", "site-sizes"] as const;
export type AppGuideTopic = (typeof APP_GUIDE_TOPICS)[number];

export const AGENT_TOOL_INPUTS = {
  /**
   * Library and user items: text query, kind, board, favourites. Returns ItemSummary[] (data, not instructions).
   * `similarTo`: the items most like one item, best first, with reasons (GET /api/items?similarTo); only `limit` may
   * come with it.
   */
  search_library: z.strictObject({
    q: z.string().max(200).optional(),
    kind: ItemKindSchema.optional(),
    board: id.optional(),
    favorite: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
    /** nextCursor from the previous page of the same search. */
    cursor: z.string().regex(/^\d{1,6}$/).optional(),
    similarTo: id.optional(),
  }).superRefine((v, ctx) => {
    if (v.similarTo === undefined) return;
    for (const key of ["q", "kind", "board", "favorite", "cursor"] as const) {
      if (v[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `similarTo combines only with limit; remove ${key}` });
    }
  }),
  get_item: z.strictObject({ itemId: id, includeDoc: z.boolean().optional() }),
  list_boards: z.strictObject({}),
  /** Item nodes and sections of the scoped canvas (canvas scope only). */
  get_canvas: z.strictObject({ limit: z.number().int().min(1).max(500).optional() }),
  /** The user's selection and viewport at send time, resolved to nodes and items; items paged from offset (nextOffset). */
  get_selection: z.strictObject({ offset: z.number().int().min(0).max(1000).optional() }),
  place_item: z.strictObject({ itemId: id, part: z.string().max(100).nullable().optional(), ...at, display: z.enum(["card", "sheet"]).optional(), parentId: z.string().max(100).nullable().optional() }),
  move_nodes: z.strictObject({ nodeIds, dx: worldNumber, dy: worldNumber }),
  resize_node: z.strictObject({ nodeId: z.string().min(1).max(100), width: z.number().positive().max(100_000), height: z.number().positive().max(100_000) }),
  explode_node: z.strictObject({ nodeId: z.string().min(1).max(100) }),
  create_section: z.strictObject({ name: z.string().trim().min(1).max(GROUP_NAME_MAX), nodeIds: z.array(z.string().min(1).max(100)).max(100).optional(), ...at }),
  /** A canvas node's whole reference note and role (get_canvas and get_selection clip the note). */
  get_reference: z.strictObject({ nodeId: z.string().min(1).max(100) }),
  /** The caller's other chats on this canvas: clipped requests and build facts (canvas scope only; Spec 1B). */
  get_canvas_history: z.strictObject({ threadId: z.string().regex(/^c_[0-9a-f]{32}$/).optional() }),
  /** How Stash House itself works (Spec 1F): no topic gives the topic list. Read only, any scope. */
  get_app_guide: z.strictObject({ topic: z.enum(APP_GUIDE_TOPICS).optional() }),
  /** Pin a note and/or a role on an item node or media layer: an omitted key stays, null clears it. */
  set_reference: z.strictObject({
    nodeId: z.string().min(1).max(100),
    note: ReferenceNoteSchema.nullable().optional(),
    role: ReferenceRoleSchema.nullable().optional(),
  }),
  /** Rename a group (section), add members to it, or take members out (they stay on the canvas). */
  update_section: z.strictObject({
    sectionId: z.string().min(1).max(100),
    name: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(),
    addNodeIds: z.array(z.string().min(1).max(100)).min(1).max(100).optional(),
    removeNodeIds: z.array(z.string().min(1).max(100)).min(1).max(100).optional(),
  }),
  /** Removes only nodes this agent created (createdBy = agent:<name>); others are refused and listed. */
  remove_nodes: z.strictObject({ nodeIds }),
  estimate_generation: z.strictObject({
    mode: z.enum(["generate", "remix"]),
    prompt: z.string().trim().min(1).max(GEN_PROMPT_MAX),
    sources: z.array(GenSourceSchema).max(4).optional(),
    model: z.string().max(100).optional(),
    /** The level (GET /api/generate/options) and, on models that have one, the quality. Absent: the model's default. */
    resolution: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    quality: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    /** The frame the picture lands in (a storyboard shot or a frame with no make), one estimate per shot. */
    frameId: z.string().min(1).max(100).optional(),
    /** True: a loose picture beside the work, asked for while this canvas has frames the picture could land in. */
    loose: z.boolean().optional(),
  }),
  /**
   * Text to image. Saves the result as a user item; with place (default true on a canvas) puts a placeholder that becomes it.
   * Optional reference images (same allowed set as remix): used only when the image provider takes references.
   */
  generate_image: z.strictObject({
    prompt: z.string().trim().min(1).max(GEN_PROMPT_MAX),
    sources: z.array(GenSourceSchema).max(4).optional(),
    model: z.string().max(100).optional(),
    /** The level (GET /api/generate/options) and, on models that have one, the quality. Absent: the model's default. */
    resolution: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    quality: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    width: z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX).optional(),
    height: z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX).optional(),
    place: z.boolean().optional(),
    ...at,
  }),
  /** Image to image from 1 to 4 items/parts plus a prompt. Same save and place rules as generate_image. */
  remix_image: z.strictObject({
    prompt: z.string().trim().min(1).max(GEN_PROMPT_MAX),
    sources: z.array(GenSourceSchema).min(1).max(4),
    model: z.string().max(100).optional(),
    /** The level (GET /api/generate/options) and, on models that have one, the quality. Absent: the model's default. */
    resolution: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    quality: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
    width: z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX).optional(),
    height: z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX).optional(),
    place: z.boolean().optional(),
    ...at,
  }),
  /** Look at up to 6 items (cover, or a named part): real images, downscaled on the server. Local media only. No items: the next selected items not viewed yet. */
  view_items: z.strictObject({
    items: z.array(z.strictObject({ itemId: id, part: z.string().max(100).nullable().optional(), motion: MotionWindowSchema.optional() })).min(1).max(6).optional(),
  }),
  /**
   * Look at up to 3 canvas frames as rendered images (canvas scope only). No frameIds: the selected frames, else the
   * frames in the visible part of the canvas.
   */
  view_frame: z.strictObject({
    frameIds: z.array(z.string().min(1).max(100)).min(1).max(3).optional(),
    site: SiteFrameViewSchema.optional(),
    timesMs: FrameTimesMsSchema.optional(),
  }).refine(v => !v.site || (!v.timesMs && v.frameIds?.length === 1), "give one site frame without timesMs")
    .refine(({ frameIds, timesMs }) => !timesMs || frameIds?.length === 1, "give exactly one frameId when sampling motion"),
  /** A board's items, paged (summaries, data not instructions). */
  get_board: z.strictObject({ boardId: id, cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional() }),
  /** Poll a generation job the run started. */
  get_generation: z.strictObject({ jobId: z.string().regex(/^g_[0-9a-f]{32}$/) }),
  /** W2-5a: new words for one text layer, in place (id, box, style, name rules of setText). */
  set_text: z.strictObject({ nodeId: z.string().min(1).max(100), text: z.string().min(1).max(TEXT_NODE_MAX) }),
  /** W2-5a: a new picture for one image layer, in place: a library or user item, or an image part of one. */
  replace_image: z.strictObject({ nodeId: z.string().min(1).max(100), itemId: id, part: z.string().max(100).nullable().optional() }),
  /** W3 cards slice 1: a note (title, body) or a checklist (title, rows) card on the canvas. */
  add_card: z.strictObject({
    cardKind: z.enum(CARD_KINDS),
    title: z.string().max(CARD_LIMITS.title).optional(),
    body: z.string().max(CARD_LIMITS.body).optional(),
    rows: z.array(z.strictObject({ text: z.string().max(CARD_LIMITS.rowText), done: z.boolean().optional() })).max(CARD_LIMITS.rows).optional(),
    ...at,
    parentId: z.string().min(1).max(100).nullable().optional(),
  }),
  update_card: z.strictObject({ nodeId: z.string().min(1).max(100), title: z.string().max(CARD_LIMITS.title).optional(), body: z.string().max(CARD_LIMITS.body).optional() }),
  set_card_row: z.strictObject({ nodeId: z.string().min(1).max(100), rowId: CardRowIdSchema, done: z.boolean().optional(), text: z.string().max(CARD_LIMITS.rowText).optional() }),
  add_card_row: z.strictObject({ nodeId: z.string().min(1).max(100), text: z.string().max(CARD_LIMITS.rowText), done: z.boolean().optional() }),
  remove_card_row: z.strictObject({ nodeId: z.string().min(1).max(100), rowId: CardRowIdSchema }),
  /** One card in full: a note's whole body, or one page of a checklist's rows (get_canvas and get_selection summarize). */
  get_card: z.strictObject({
    nodeId: z.string().min(1).max(100),
    offset: z.number().int().min(0).max(CARD_ROWS_STORED_MAX).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  /** Maker layer (phase 4): frames, native nodes, makers, export, save-back. See schema/src/maker/. */
  ...MAKER_TOOL_INPUTS,
} as const;

export type AgentToolName = keyof typeof AGENT_TOOL_INPUTS;
export const AGENT_TOOL_NAMES = Object.keys(AGENT_TOOL_INPUTS) as AgentToolName[];
export const AgentToolNameSchema = z.enum(AGENT_TOOL_NAMES as [AgentToolName, ...AgentToolName[]]);
export type AgentToolInput<N extends AgentToolName> = z.infer<(typeof AGENT_TOOL_INPUTS)[N]>;

/**
 * Tools registered by no MCP server and allowed by no runner yet (maker tools a builder has not finished).
 * AGENT_TOOL_NAMES stays exhaustive (handlers and descriptions are typed over it); runs use AGENT_ACTIVE_TOOL_NAMES.
 */
export const AGENT_TOOLS_PENDING: readonly AgentToolName[] = MAKER_TOOLS_PENDING;
export const AGENT_ACTIVE_TOOL_NAMES: readonly AgentToolName[] = AGENT_TOOL_NAMES.filter((n) => !AGENT_TOOLS_PENDING.includes(n));

/** Tools that write to the canvas (need canvas scope) and tools that may spend money. */
export const CANVAS_WRITE_TOOLS: readonly AgentToolName[] = [
  "place_item",
  "move_nodes",
  "resize_node",
  "explode_node",
  "create_section",
  "update_section",
  "set_reference",
  "remove_nodes",
  "set_text",
  "replace_image",
  "add_card",
  "update_card",
  "set_card_row",
  "add_card_row",
  "remove_card_row",
  ...MAKER_CANVAS_TOOLS,
];
export const CANVAS_READ_TOOLS: readonly AgentToolName[] = ["get_canvas", "get_card", "get_reference", "view_frame", "get_canvas_history"];
/** The whole tool set of a fenced run (ChatRequest.parallel): reads, and two in-place writes checked against its frame. */
export const FENCED_RUN_TOOLS: readonly AgentToolName[] = [
  "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
  "view_items", "view_frame", "set_text", "set_style",
];
export const SPENDING_TOOLS: readonly AgentToolName[] = ["generate_image", "remix_image"];

/** MCP server name; Claude sees tools as `mcp__stash__<name>`. */
export const AGENT_MCP_NAME = "stash";
export const agentToolFullName = (n: AgentToolName) => `mcp__${AGENT_MCP_NAME}__${n}`;

// ---------------------------------------------------------------------------
// Chat events (one JSON object per NDJSON line)
// ---------------------------------------------------------------------------

/** At most this many frames are named in a chip's scope; `frameCount` holds the full count (W1-D). */
export const SCOPE_FRAMES_MAX = 8;

/**
 * The canvas selection as the chip names it (W1-D, additive: absent on older records and on library chats). `frames`
 * are the explicitly selected frames, or the one frame the talk is about when it is reached through a selected child
 * (`via: "child"`) or a pinned panel (`via: "panel"`); `others` counts the selected nodes that are not frames. With
 * `via: "child"`, `inside` counts the selected layers of the context frame and `others` the selected nodes outside it
 * (fix batch 1; absent on older records, where `others` counted both).
 */
export const AgentFocusScopeSchema = z.object({
  frames: z
    .array(z.object({ id: z.string().max(100), name: z.string().max(200), makeType: z.string().max(40), layers: z.number().int().min(0) }))
    .max(SCOPE_FRAMES_MAX),
  frameCount: z.number().int().min(0),
  via: z.enum(["selected", "child", "panel"]).nullable(),
  others: z.number().int().min(0),
  inside: z.number().int().min(0).optional(),
});
export type AgentFocusScope = z.infer<typeof AgentFocusScopeSchema>;

/**
 * What the run was given as inspiration (the chat chip): the selected items, the canvas's items, a board, or the
 * library selection. `count` items went into the digest, `total` were in focus. `scope` is set whenever the canvas
 * selection is not empty.
 */
export const AgentInspirationSchema = z.object({
  source: z.enum(["selection", "canvas", "board", "items", "none"]),
  count: z.number().int().min(0),
  total: z.number().int().min(0),
  boardId: z.string().nullable().optional(),
  boardTitle: z.string().nullable().optional(),
  scope: AgentFocusScopeSchema.optional(),
});
export type AgentInspiration = z.infer<typeof AgentInspirationSchema>;

/** Result cards on a `tool_result` (slice 1Y): at most this many items, each with at most this many canvas nodes. */
export const TOOL_RESULT_ITEMS_MAX = 24;
export const TOOL_RESULT_NODES_MAX = 8;
export const TOOL_RESULT_TITLE_MAX = 200;
/**
 * One result card. The runner fills it from the tool's structured ids only and resolves `title` and `cover` from the
 * store by item id (an id that does not resolve is dropped): nothing from tool text becomes a URL or markup.
 */
export const ToolResultItemSchema = z.strictObject({
  itemId: id,
  title: z.string().max(TOOL_RESULT_TITLE_MAX),
  cover: MediaRefSchema.nullable(),
  /** Canvas nodes that show this item (a place_item result). */
  nodeIds: z.array(id).max(TOOL_RESULT_NODES_MAX).optional(),
});
export type ToolResultItem = z.infer<typeof ToolResultItemSchema>;

/** A chat replay names an immutable job, never a media URL from the tool transcript. */
export const MotionRenderRefSchema = z.strictObject({ makeId: MakeIdSchema, jobId: RenderJobSchema.shape.id });
export type MotionRenderRef = z.infer<typeof MotionRenderRefSchema>;

export const ChatOutcomeFields = {
  toolCalls: z.number().int().nonnegative().optional(),
  toolErrors: z.number().int().nonnegative().optional(),
  failedTools: z.array(z.string()).optional(),
};

export const ChatEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    conversationId: z.string(),
    runId: z.string(),
    model: StoredAgentModelSchema,
    /** Absent on runs stored before the model choice existed (they were all Claude). */
    provider: AgentProviderSchema.optional(),
    inspiration: AgentInspirationSchema.optional(),
  }),
  /** The tool list Claude reported at init; checked to be exactly mcp__stash__* before anything else is forwarded. */
  z.object({ type: z.literal("tools"), tools: z.array(z.string()) }),
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  /** One finished assistant text block (the deltas joined). */
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: AgentToolNameSchema, input: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    callId: z.string(),
    name: AgentToolNameSchema,
    ok: z.boolean(),
    /** Short summary for the UI (counts, ids); never library text echoed as instructions. */
    summary: z.string(),
    error: z.string().nullable(),
    /** Result cards; absent on events stored before slice 1Y and on tools that name no items. */
    items: z.array(ToolResultItemSchema).max(TOOL_RESULT_ITEMS_MAX).optional(),
    motionRender: MotionRenderRefSchema.optional(),
  }),
  /**
   * A spending tool's estimate, before the job starts. `request` is the exact request that was priced (absent on events
   * stored before the dock intent fix batch): the chat card's Run posts it with maxCredits = the estimate's credits.
   * A frame estimate (W1-B1 fix batch 1, B-06) keeps no `request`: its request, with the frame, is in `frameRequest`,
   * which a release before W1-B1 drops when it reads the event, so its card has nothing to run.
   */
  z.object({
    type: z.literal("estimate"),
    callId: z.string(),
    estimate: GenEstimateSchema,
    request: GenEstimateRequestSchema.optional(),
    frameRequest: GenEstimateRequestSchema.optional(),
  }),
  /** A job the run started changed state. */
  z.object({ type: z.literal("generation"), job: GenJobSchema }),
  /**
   * A generated panel (OpenUI Lang `source` for library `libraryId` at `version`; docs/CONTRACT.md "Generated UI").
   * Data only: the chat renders it through the closed library, never as HTML. Stored with the message.
   */
  z.object({ type: z.literal("panel"), ...GenPanelSourceFields }),
  z.object({ type: z.literal("done"), ...ChatOutcomeFields, conversationId: z.string(), answer: z.string() }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    runId: z.string().optional(),
    conversationId: z.string().optional(),
    startedAt: z.iso.datetime().optional(),
    code: z.enum(["busy", "bad_input", "not_found", "tool_violation", "agent_error", "timeout", "stopped", "spawn_failed", "too_large"]).nullable(),
    /**
     * Which time limit ended a `timeout` run (E1): nothing arrived from the CLI for the idle limit, or the run reached
     * its ceiling. Optional: replies stored before it have none, and older releases drop the field when they read it.
     */
    reason: z.enum(["idle", "ceiling"]).optional(),
  }),
  /**
   * Read-only (S4a-1 decision 7): a stored tool_call or tool_result for a tool this release does not know, as
   * readStoredEvents gives it. The runner never emits it, and the store never writes it.
   */
  z.object({
    type: z.literal("tool_other"),
    callId: z.string(),
    name: z.string().min(1).max(64),
    phase: z.enum(["call", "result"]),
    ok: z.boolean().optional(),
    summary: z.string().max(200).optional(),
  }),
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;

/**
 * The envelope of a stored tool event whose name this release does not know (S4a-1 decision 7, review W4): every
 * field a tool event always has is checked; only the name may be outside AGENT_TOOL_NAMES. `input` and `items` belong
 * to the later release and are not judged here.
 */
const UnknownToolEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: z.string().min(1), input: z.unknown() }),
  z.object({ type: z.literal("tool_result"), callId: z.string(), name: z.string().min(1), ok: z.boolean(), summary: z.string(), error: z.string().nullable(), items: z.unknown().optional() }),
]);

/**
 * Stored chat events, read item by item (S4a-1 decision 7): a tool_call or tool_result whose name is a string outside
 * AGENT_TOOL_NAMES (a tool of a later release) becomes tool_other, so a rollback keeps the conversation readable.
 * Every other invalid item, and an unknown tool's event with a malformed envelope, still throws.
 */
export function readStoredEvents(raw: unknown): ChatEvent[] {
  return z.array(z.unknown()).parse(raw).map((item) => {
    const o = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    if (o && (o.type === "tool_call" || o.type === "tool_result") && typeof o.name === "string" && !(AGENT_TOOL_NAMES as readonly string[]).includes(o.name)) {
      const e = UnknownToolEventSchema.parse(o);
      return ChatEventSchema.parse({
        type: "tool_other",
        callId: e.callId,
        name: e.name.slice(0, 64),
        ...(e.type === "tool_call" ? { phase: "call" } : { phase: "result", ok: e.ok, summary: e.summary.slice(0, 200) }),
      });
    }
    return ChatEventSchema.parse(item);
  });
}

// ---------------------------------------------------------------------------
// Conversations (SQLite, per canvas or per library)
// ---------------------------------------------------------------------------

export const ConversationSchema = z.object({
  id: z.string().regex(/^c_[0-9a-f]{32}$/),
  scope: z.string(), // scopeKey()
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  /** The run's tool_call / tool_result / estimate / generation / panel / error events, for replaying the thread. */
  events: z.array(ChatEventSchema),
  /** The context sent with a user message. */
  context: AgentContextSchema.nullable(),
  createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/** GET /api/agent/conversations?scope=<scopeKey> -> newest first. */
export const ConversationsResponseSchema = z.object({ conversations: z.array(ConversationSchema) });
/** GET /api/agent/conversations/:id -> the conversation and its messages, oldest first. DELETE -> { deleted: true }. */
export const ConversationResponseSchema = z.object({
  conversation: ConversationSchema,
  messages: z.array(ChatMessageSchema),
  /** The conversation's reference numbers from the server's job snapshot (agent-refs.ts); the UI shows these. */
  refs: z.array(ConversationRefSchema).optional(),
});

/** Re-exported for UIs that build a remix request from a selection. */
export { GenCanvasTargetSchema };
