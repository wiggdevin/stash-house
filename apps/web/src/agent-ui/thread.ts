import {
  AGENT_MODEL_REGISTRY, AGENT_PROVIDER_LABELS, DESIGN_SKILLS, PAID_RUN_OFF_MESSAGE, type DesignSkill,
  type AgentContext, type AgentFocusScope, type AgentInspiration, type AgentProvider, type AgentToolName,
  type ChatEvent, type ChatMessage, type GenErrorCode, type GenEstimate, type GenEstimateRequest, type GenJob,
  type MotionRenderRef, type ResearchResultItem, type ToolResultItem, sanitizeResearchPayload,
} from "@stash/schema";
import { trayLibraryId } from "@/genui/lib/tray/source";

export type TurnPart =
  | { kind: "text"; text: string; open: boolean }
  | { kind: "tool"; callId: string; name: UiToolName; status: "running" | "ok" | "error"; summary: string; error: string | null; items?: readonly ToolResultItem[]; motionRender?: MotionRenderRef; research?: ResearchPart }
  | { kind: "estimate"; callId: string; started?: true; estimate: GenEstimate; request?: GenEstimateRequest; frameRequest?: GenEstimateRequest }
  | { kind: "generation"; job: GenJob } | { kind: "panel"; libraryId: string; version: number; source: string };
/** Typed results of a successful research_web call. Older summary-only turns have no such key and are never refetched. */
export interface ResearchPart { results: ResearchResultItem[]; warnings: string[] }
export interface TurnReceipt { receiptId: string; summary: string; undoable: boolean; changeCount: number; undone?: boolean; undoSummary?: string; }
export interface UserTurn { files?: File[]; id: string; role: "user"; text: string; context: AgentContext | null; }
export interface AssistantTurn { id: string; conversationId?: string; runId?: string; role: "assistant"; status: "running" | "done" | "error" | "stopped"; parts: TurnPart[]; model: string | null; provider: AgentProvider | null; inspiration: AgentInspiration | null; skills?: string[]; error: string | null; cutOff?: boolean; interruptedFrameId?: string; receipt?: TurnReceipt; }
export type Turn = UserTurn | AssistantTurn;

const OTHER_TOOL = "(other tool)";
type UiToolName = AgentToolName | typeof OTHER_TOOL;

export const TOOL_LABELS: Readonly<Record<UiToolName, string>> = Object.assign(Object.create(null) as Record<UiToolName, string>, {
  [OTHER_TOOL]: "Other tool", search_library: "Search library", report_friction: "Report friction", get_item: "Read item",
  list_boards: "List boards", get_canvas: "Read canvas", get_selection: "Read selection", get_card: "Read card",
  place_item: "Place item", move_nodes: "Move layers", resize_node: "Resize node", explode_node: "Explode node",
  create_section: "Create section", update_section: "Update group", get_reference: "Read note",
  get_canvas_history: "Read chat history", get_app_guide: "Read app guide", get_design_skill: "Read design skill", set_reference: "Pin note",
  remove_nodes: "Remove layers", estimate_generation: "Estimate generation", generate_image: "Generate image",
  remix_image: "Remix image", get_generation: "Check generation", view_items: "View items", view_frame: "Look at frames",
  get_board: "Read board", create_frame: "Create frame", add_text: "Add text", add_layer: "Add layer",
  add_shape: "Add shape", add_elements: "Draw elements", reorder_layers: "Reorder layers", set_style: "Set style",
  set_text: "Set text", replace_image: "Replace image", add_card: "Add card", update_card: "Edit card",
  set_card_row: "Tick row", add_card_row: "Add row", remove_card_row: "Remove row", apply_palette: "Apply palette",
  layout_frame: "Lay out frame", get_facets: "Read facets", export_frame: "Export frame", save_make: "Save to library",
  make_brand_kit: "Make brand kit", compose_ad: "Compose ad", build_site: "Build site", edit_site: "Edit site",
  rebuild_site_section: "Rebuild site section", read_site: "Read site", change_site: "Change site",
  duplicate_site: "Duplicate site", make_clip: "Make clip", render_clip: "Render clip", apply_recipe: "Apply recipe",
  search_web_references: "Search web references", make_storyboard: "Make storyboard", make_app_screens: "Make app screens",
  link_screens: "Link screens", animate_nodes: "Animate layers", render_motion: "Render motion",
  create_board: "Create board", update_board: "Update board", delete_board: "Delete board",
  merge_boards: "Merge boards", duplicate_board: "Duplicate board", set_board_prefs: "Set board prefs",
  reorder_boards: "Reorder boards", manage_saves: "Manage saves", create_item: "Create item",
  update_item: "Update item", delete_item: "Delete item", crop_item: "Crop item",
  set_favorite: "Set favorite", manage_pills: "Manage pills", manage_picks: "Manage picks",
  list_canvases: "List canvases", create_canvas: "Create canvas", rename_canvas: "Rename canvas",
  delete_canvas: "Delete canvas", place_assets: "Place assets", rename_node: "Rename layer",
  duplicate_nodes: "Duplicate layers", set_node_lock: "Set layer lock", set_node_visibility: "Set layer visibility",
  transform_node: "Transform layer", set_item_display: "Set item display", set_item_view: "Set item view",
  detach_node: "Detach layer", reorder_nodes: "Reorder layers", resize_frame_preset: "Resize frame",
  update_storyboard_shot: "Update shot", manage_live_panel: "Update live panel", ui_command: "Update workspace",
  research_web: "Research web", collect_inspiration: "Collect inspiration", save_web_asset: "Save web asset", manage_chrome: "Customize toolbar",
  list_components: "List components", get_component: "Inspect component",
  create_component: "Create component", update_component: "Update component", video_to_component: "Open a video in Motion",
  undo_run: "Undo run",
});

type ToolPart = Extract<TurnPart, { kind: "tool" }>;
/** Tool errors name items by id and end in a code, for the agent. The chat shows neither. */
export const plainError = (error: string) => error.replace(/^source [A-Za-z0-9_:.-]+(?: part \S+)? (?=(?:is|has|file|not)\b)/, "the source ").replace(/\b(item|source) u_[0-9a-f]{32}\b/g, "the $1").replace(/(?: \((?:[a-z]+(?:_[a-z]+)+|internal|canceled)\))+$/, "");
export function toolSummaryText(part: Pick<ToolPart, "name" | "summary" | "error" | "items">): string {
  if (part.error) return plainError(part.error);
  const s = part.summary;
  switch (part.name) {
    case "ui_command": return "";
    case "place_item": return /^placed\b/.test(s) ? (part.items?.[0]?.title.trim() ? `Placed ${part.items[0].title.trim()}` : "Placed on the canvas") : s;
    case "search_web_references": return s.replace(/,\s*set (?:wr_[0-9a-f]{16}|\?)$/, "");
    case "build_site": case "edit_site": case "rebuild_site_section": case "change_site": case "duplicate_site": return s.replace(/, make [A-Za-z0-9_-]{1,100}$/, "");
    case "get_item": { const m = /^item \S+( with doc)?$/.exec(s); return m ? `1 item${m[1] ?? ""}` : s; }
    case "create_section": return /^section \S+$/.test(s) ? "section added" : s;
    case "generate_image": case "remix_image": case "get_generation": { const m = /^job \S+ (\S+)$/.exec(s); return m ? `job ${m[1]}` : s; }
    default: return s;
  }
}

export const isMockJob = (job: { provider: string }) => job.provider === "mock";
export const GEN_ERROR_WORDS: Record<GenErrorCode, string> = {
  cap_exceeded: "Today's generation cap is reached", estimate_changed: "The price changed; estimate again",
  provider_auth: "The image provider is not signed in", provider_credits: "The image provider is out of credits",
  provider_rejected: "The image provider refused this prompt", provider_timeout: "The image provider timed out",
  provider_error: "The image provider failed", bad_result: "The provider returned an unusable image",
  source_not_found: "A source image could not be found", source_not_image: "A source is not an image",
  references_unsupported: "This image provider cannot use reference images", canceled: "Canceled",
  internal: "Something went wrong on this machine", paid_run_off: PAID_RUN_OFF_MESSAGE.replace(/\.$/, ""),
};
const ERROR_WORDS: Record<string, string> = {
  busy: "The agent is still answering in this chat.", bad_input: "The message could not be sent.",
  not_found: "That conversation no longer exists.", tool_violation: "The agent stopped: it was offered tools it may not use.",
  agent_error: "The agent failed.", timeout: "The agent took too long and was stopped.", stopped: "Stopped.",
  spawn_failed: "The agent could not start on this machine.", too_large: "The answer was too large and was cut off.",
};
export const newAssistantTurn = (id: string): AssistantTurn => ({ id, role: "assistant", status: "running", parts: [], model: null, provider: null, inspiration: null, error: null });

export function scopeText(scope: AgentFocusScope, o: { items: number; onCanvas: number }): string {
  const layers = (n: number) => (n === 0 ? "no layers" : n === 1 ? "1 layer" : `${n} layers`), first = scope.frames[0], name = first?.name || "Untitled";
  if (scope.via === "selected") {
    const head = scope.frameCount === 1 ? `Frame: ${name} · ${layers(first?.layers ?? 0)}` : scope.frames.length === scope.frameCount ? `${scope.frameCount} frames · ${layers(scope.frames.reduce((s, f) => s + f.layers, 0))}` : `${scope.frameCount} frames`;
    return scope.others ? `${head} · +${scope.others} selected` : head;
  }
  if (scope.via === "child") return scope.inside === undefined ? `Frame: ${name} · ${scope.others} selected` : scope.others ? `Frame: ${name} · ${scope.inside} selected · +${scope.others} outside` : `Frame: ${name} · ${scope.inside} selected`;
  if (scope.via === "panel") return `Frame: ${name} · from a panel`;
  return o.items ? `Using ${o.items} selected` : o.onCanvas ? `${scope.others} selected · canvas for reference` : `${scope.others} selected`;
}
export function inspirationText(i: AgentInspiration | null | undefined): string | null {
  if (i?.scope) return scopeText(i.scope, { items: i.source === "selection" ? i.total : 0, onCanvas: i.source === "canvas" ? i.total : 0 });
  if (!i || i.source === "none" || !i.total) return null;
  if (i.source === "canvas") return `Using ${i.total} ${i.total === 1 ? "item" : "items"} on this canvas`;
  return i.source === "board" ? `Using board ${i.boardTitle || "this board"} (${i.total})` : `Using ${i.total} selected`;
}
export function skillsText(skills: readonly string[] | undefined): string | null {
  const names = (skills ?? []).flatMap((s) => (Object.hasOwn(DESIGN_SKILLS, s) ? [DESIGN_SKILLS[s as DesignSkill]] : []));
  return names.length ? `${names.length === 1 ? "Skill" : "Skills"}: ${names.join(", ")}` : null;
}
export function modelLabel(turn: Pick<AssistantTurn, "model" | "provider"> & { parts?: readonly TurnPart[] }): string | null {
  if (!turn.model || turn.parts?.some((p) => p.kind === "panel" && p.libraryId === trayLibraryId)) return null;
  const entry = AGENT_MODEL_REGISTRY.find((m) => m.id === turn.model), provider = turn.provider ?? entry?.provider ?? null;
  return entry ? entry.label : provider ? `${AGENT_PROVIDER_LABELS[provider]} · ${turn.model}` : turn.model;
}

const closeText = (parts: TurnPart[]): TurnPart[] => { const last = parts.at(-1); return last?.kind === "text" && last.open ? [...parts.slice(0, -1), { ...last, open: false }] : parts; };
const settleTools = (parts: TurnPart[], status: "ok" | "error"): TurnPart[] => parts.map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status, ...(status === "error" ? { error: null } : {}) } : p));
const upsertPart = (parts: TurnPart[], match: (p: TurnPart) => boolean, next: TurnPart): TurnPart[] => {
  const i = parts.findIndex(match);
  return i < 0 ? [...closeText(parts), next] : parts.map((p, j) => (j === i ? next : p));
};

/**
 * The research a tool part shows, from an event's untrusted payload: each row is checked on its own against the shared
 * result schema and dropped when invalid, the first row per URL wins, and the list keeps the shared cap. Undefined when
 * no row survives and there is no warning. Live and replayed events both go through here.
 */
export function researchPartOf(raw: unknown): ResearchPart | undefined {
  const payload = sanitizeResearchPayload(raw);
  if (!payload) return undefined;
  const urls = new Set<string>();
  const results = payload.results.filter((r) => !urls.has(r.url) && Boolean(urls.add(r.url)));
  return results.length || payload.warnings.length ? { results, warnings: payload.warnings } : undefined;
}

export const applyEvent = (turn: AssistantTurn, e: ChatEvent): AssistantTurn => reduceEvent(turn, e, false);
function reduceEvent(turn: AssistantTurn, e: ChatEvent, replay: boolean): AssistantTurn {
  const { parts } = turn, last = parts.at(-1);
  switch (e.type) {
    case "start": return { ...turn, runId: e.runId, conversationId: replay ? turn.conversationId : e.conversationId, model: e.model, provider: e.provider ?? null, inspiration: e.inspiration ?? null, ...(e.skills?.length ? { skills: e.skills } : {}) };
    case "tools": return turn;
    case "text_delta":
    case "text": {
      const open = e.type === "text_delta", text = last?.kind === "text" && last.open && open ? last.text + e.text : e.text;
      return { ...turn, parts: [...(last?.kind === "text" && last.open ? parts.slice(0, -1) : parts), { kind: "text", text, open }] };
    }
    case "tool_call": return parts.some((p) => p.kind === "tool" && p.callId === e.callId) ? turn : { ...turn, parts: [...closeText(parts), { kind: "tool", callId: e.callId, name: e.name, status: "running", summary: "", error: null }] };
    case "tool_result": {
      const research = e.ok && e.name === "research_web" && e.research ? researchPartOf(e.research) : undefined;
      return { ...turn, parts: upsertPart(parts, (p) => p.kind === "tool" && p.callId === e.callId, { kind: "tool", callId: e.callId, name: e.name, status: e.ok ? "ok" : "error", summary: e.summary, error: e.error, ...(e.items?.length ? { items: e.items } : {}), ...(e.ok && e.name === "render_motion" && e.motionRender ? { motionRender: e.motionRender } : {}), ...(research ? { research } : {}) }) };
    }
    case "tool_other": return e.phase === "call" ? turn : { ...turn, parts: upsertPart(parts, (p) => p.kind === "tool" && p.callId === e.callId, { kind: "tool", callId: e.callId, name: OTHER_TOOL, status: e.ok === false ? "error" : "ok", summary: `Used a tool (${e.name})${e.summary ? `: ${e.summary}` : ""}`, error: null }) };
    case "estimate": return { ...turn, parts: [...closeText(parts), { kind: "estimate", callId: e.callId, ...(e.started ? { started: true as const } : {}), estimate: e.estimate, ...(e.request ? { request: e.request } : {}), ...(e.frameRequest ? { frameRequest: e.frameRequest } : {}) }] };
    case "generation": return { ...turn, parts: upsertPart(parts, (p) => p.kind === "generation" && p.job.id === e.job.id, { kind: "generation", job: e.job }) };
    case "panel": {
      const panel: TurnPart = { kind: "panel", libraryId: e.libraryId, version: e.version, source: e.source };
      return { ...turn, parts: replay ? [...closeText(parts), panel] : upsertPart(parts, (p) => p.kind === "panel", panel) };
    }
    case "client_command": return turn;
    case "receipt": return { ...turn, receipt: { receiptId: e.receiptId, summary: e.summary, undoable: e.undoable, changeCount: e.changeCount, ...(e.undone ? { undone: true } : {}) } };
    case "done": {
      const closed = closeText(parts), withAnswer = closed.some((p) => p.kind === "text" && p.text.trim()) || !e.answer.trim() ? closed : [...closed, { kind: "text" as const, text: e.answer, open: false }];
      return { ...turn, status: "done", parts: settleTools(withAnswer, "ok") };
    }
    case "error": return {
      ...turn, parts: settleTools(closeText(parts), "error"), status: e.code === "stopped" ? "stopped" : "error",
      error: e.code === "stopped" ? "Stopped." : e.message || (e.code ? ERROR_WORDS[e.code] : null) || "The agent failed.", ...(e.code === "timeout" ? { cutOff: true } : {}),
    };
  }
}

const READ_ONLY_TOOLS: ReadonlySet<UiToolName> = new Set<UiToolName>([
  "search_library", "get_item", "list_boards", "get_canvas", "get_selection", "get_card", "get_reference", "estimate_generation",
  "get_generation", "view_items", "view_frame", "get_board", "get_facets", "read_site", "search_web_references", "get_canvas_history", "get_app_guide", "get_design_skill", "report_friction", "list_canvases", "research_web",
  "list_components", "get_component", "video_to_component",
]);
const NO_CHANGE = /^(?:removed 0,|card unchanged$|row already gone$)/;
export const savedSteps = (turn: Pick<AssistantTurn, "parts">) =>
  turn.parts.flatMap((p) => (p.kind === "tool" && p.status === "ok" && p.name !== OTHER_TOOL && p.name !== "ui_command" && !READ_ONLY_TOOLS.has(p.name) && !NO_CHANGE.test(p.summary) ? [`${TOOL_LABELS[p.name]}: ${toolSummaryText(p)}`] : []));
export const CONTINUE_MESSAGE = "Continue where you stopped.";

export function finishTurn(turn: AssistantTurn, how: "ended" | "stopped" | { error: string }): AssistantTurn {
  if (turn.status !== "running") return turn;
  const parts = settleTools(closeText(turn.parts), "error");
  if (how === "stopped") return { ...turn, parts, status: "stopped", error: "Stopped." };
  return { ...turn, parts, status: "error", error: how === "ended" ? (turnText(turn).trim() ? "The reply was interrupted." : "The agent stopped without an answer.") : how.error };
}
export function turnsFromMessages(messages: ChatMessage[]): Turn[] {
  return messages.map((m): Turn => {
    if (m.role === "user") return { id: m.id, role: "user", text: m.text, context: m.context };
    let t: AssistantTurn = { ...newAssistantTurn(m.id), conversationId: m.conversationId };
    for (const e of m.events) if (e.type !== "text_delta" && e.type !== "text" && e.type !== "done") t = reduceEvent(t, e, true);
    if (m.text.trim()) t = { ...t, parts: [...closeText(t.parts), { kind: "text", text: m.text, open: false }] };
    return t.status === "running" ? { ...t, status: "done", parts: settleTools(t.parts, "ok") } : t;
  });
}
export const turnText = (t: AssistantTurn) => t.parts.filter((p): p is Extract<TurnPart, { kind: "text" }> => p.kind === "text").map((p) => p.text).join("\n\n");
