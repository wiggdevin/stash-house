import {
  AGENT_MODEL_REGISTRY, AGENT_PROVIDER_LABELS, PAID_RUN_OFF_MESSAGE,
  type AgentContext, type AgentFocusScope, type AgentInspiration, type AgentProvider, type AgentToolName,
  type ChatEvent, type ChatMessage, type GenErrorCode, type GenEstimate, type GenEstimateRequest, type GenJob,
  type MotionRenderRef, type ToolResultItem,
} from "@stash/schema";
import { trayLibraryId } from "@/genui/lib/tray/source";

export type TurnPart =
  | { kind: "text"; text: string; open: boolean }
  | { kind: "tool"; callId: string; name: UiToolName; status: "running" | "ok" | "error"; summary: string; error: string | null; items?: readonly ToolResultItem[]; motionRender?: MotionRenderRef }
  | { kind: "estimate"; callId: string; estimate: GenEstimate; request?: GenEstimateRequest; frameRequest?: GenEstimateRequest }
  | { kind: "generation"; job: GenJob }
  | { kind: "panel"; libraryId: string; version: number; source: string };

export interface UserTurn { id: string; role: "user"; text: string; context: AgentContext | null; }
export interface AssistantTurn {
  id: string;
  conversationId?: string;
  runId?: string;
  role: "assistant";
  status: "running" | "done" | "error" | "stopped";
  parts: TurnPart[];
  model: string | null;
  provider: AgentProvider | null;
  inspiration: AgentInspiration | null;
  error: string | null;
  cutOff?: boolean;
  interruptedFrameId?: string;
}
export type Turn = UserTurn | AssistantTurn;

export const OTHER_TOOL = "(other tool)";
export type UiToolName = AgentToolName | typeof OTHER_TOOL;

const LABELS: Record<UiToolName, string> = {
  [OTHER_TOOL]: "Other tool", search_library: "Search library", report_friction: "Report friction", get_item: "Read item",
  list_boards: "List boards", get_canvas: "Read canvas", get_selection: "Read selection", get_card: "Read card",
  place_item: "Place item", move_nodes: "Move layers", resize_node: "Resize node", explode_node: "Explode node",
  create_section: "Create section", update_section: "Update group", get_reference: "Read note",
  get_canvas_history: "Read chat history", get_app_guide: "Read app guide", set_reference: "Pin note",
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
};
export const TOOL_LABELS: Readonly<Record<UiToolName, string>> = Object.assign(Object.create(null) as Record<UiToolName, string>, LABELS);

type ToolPart = Extract<TurnPart, { kind: "tool" }>;

export function toolSummaryText(part: Pick<ToolPart, "name" | "summary" | "error" | "items">): string {
  if (part.error) return part.error;
  const s = part.summary;
  switch (part.name) {
    case "place_item": {
      if (!/^placed\b/.test(s)) return s;
      const title = part.items?.[0]?.title.trim();
      return title ? `Placed ${title}` : "Placed on the canvas";
    }
    case "search_web_references": return s.replace(/,\s*set (?:wr_[0-9a-f]{16}|\?)$/, "");
    case "build_site": case "edit_site": case "rebuild_site_section": case "change_site": case "duplicate_site":
      return s.replace(/, make [A-Za-z0-9_-]{1,100}$/, "");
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
  const layers = (n: number) => (n === 0 ? "no layers" : n === 1 ? "1 layer" : `${n} layers`);
  const first = scope.frames[0], name = first?.name || "Untitled";
  if (scope.via === "selected") {
    const head = scope.frameCount === 1
      ? `Frame: ${name} · ${layers(first?.layers ?? 0)}`
      : scope.frames.length === scope.frameCount ? `${scope.frameCount} frames · ${layers(scope.frames.reduce((s, f) => s + f.layers, 0))}` : `${scope.frameCount} frames`;
    return scope.others ? `${head} · +${scope.others} selected` : head;
  }
  if (scope.via === "child") {
    if (scope.inside === undefined) return `Frame: ${name} · ${scope.others} selected`;
    return scope.others ? `Frame: ${name} · ${scope.inside} selected · +${scope.others} outside` : `Frame: ${name} · ${scope.inside} selected`;
  }
  if (scope.via === "panel") return `Frame: ${name} · from a panel`;
  return o.items ? `Using ${o.items} selected` : o.onCanvas ? `${scope.others} selected · canvas for reference` : `${scope.others} selected`;
}

export function inspirationText(i: AgentInspiration | null | undefined): string | null {
  if (i?.scope) return scopeText(i.scope, { items: i.source === "selection" ? i.total : 0, onCanvas: i.source === "canvas" ? i.total : 0 });
  if (!i || i.source === "none" || !i.total) return null;
  if (i.source === "canvas") return `Using ${i.total} ${i.total === 1 ? "item" : "items"} on this canvas`;
  if (i.source === "board") return `Using board ${i.boardTitle || "this board"} (${i.total})`;
  return `Using ${i.total} selected`;
}

export function modelLabel(turn: Pick<AssistantTurn, "model" | "provider"> & { parts?: readonly TurnPart[] }): string | null {
  if (!turn.model || turn.parts?.some((p) => p.kind === "panel" && p.libraryId === trayLibraryId)) return null;
  const entry = AGENT_MODEL_REGISTRY.find((m) => m.id === turn.model);
  const provider = turn.provider ?? entry?.provider ?? null;
  return entry ? entry.label : provider ? `${AGENT_PROVIDER_LABELS[provider]} · ${turn.model}` : turn.model;
}

const closeText = (parts: TurnPart[]): TurnPart[] => {
  const last = parts.at(-1);
  return last?.kind === "text" && last.open ? [...parts.slice(0, -1), { ...last, open: false }] : parts;
};
const upsertTool = (parts: TurnPart[], line: Extract<TurnPart, { kind: "tool" }>): TurnPart[] => {
  const i = parts.findIndex((p) => p.kind === "tool" && p.callId === line.callId);
  return i < 0 ? [...closeText(parts), line] : parts.map((p, j) => (j === i ? line : p));
};

export const applyEvent = (turn: AssistantTurn, e: ChatEvent): AssistantTurn => reduceEvent(turn, e, false);

function reduceEvent(turn: AssistantTurn, e: ChatEvent, replay: boolean): AssistantTurn {
  const { parts } = turn, last = parts.at(-1);
  switch (e.type) {
    case "start":
      return { ...turn, runId: e.runId, conversationId: replay ? turn.conversationId : e.conversationId, model: e.model, provider: e.provider ?? null, inspiration: e.inspiration ?? null };
    case "tools": return turn;
    case "text_delta":
      return last?.kind === "text" && last.open
        ? { ...turn, parts: [...parts.slice(0, -1), { ...last, text: last.text + e.text }] }
        : { ...turn, parts: [...parts, { kind: "text", text: e.text, open: true }] };
    case "text":
      return last?.kind === "text" && last.open
        ? { ...turn, parts: [...parts.slice(0, -1), { kind: "text", text: e.text, open: false }] }
        : { ...turn, parts: [...parts, { kind: "text", text: e.text, open: false }] };
    case "tool_call":
      return parts.some((p) => p.kind === "tool" && p.callId === e.callId)
        ? turn : { ...turn, parts: [...closeText(parts), { kind: "tool", callId: e.callId, name: e.name, status: "running", summary: "", error: null }] };
    case "tool_result":
      return {
        ...turn,
        parts: upsertTool(parts, {
          kind: "tool", callId: e.callId, name: e.name, status: e.ok ? "ok" : "error", summary: e.summary, error: e.error,
          ...(e.items?.length ? { items: e.items } : {}),
          ...(e.ok && e.name === "render_motion" && e.motionRender ? { motionRender: e.motionRender } : {}),
        }),
      };
    case "tool_other":
      if (e.phase === "call") return turn;
      return { ...turn, parts: upsertTool(parts, { kind: "tool", callId: e.callId, name: OTHER_TOOL, status: e.ok === false ? "error" : "ok", summary: `Used a tool (${e.name})${e.summary ? `: ${e.summary}` : ""}`, error: null }) };
    case "estimate":
      return { ...turn, parts: [...closeText(parts), { kind: "estimate", callId: e.callId, estimate: e.estimate, ...(e.request ? { request: e.request } : {}), ...(e.frameRequest ? { frameRequest: e.frameRequest } : {}) }] };
    case "generation": {
      const i = parts.findIndex((p) => p.kind === "generation" && p.job.id === e.job.id);
      return { ...turn, parts: i >= 0 ? parts.map((p, j) => (j === i ? { kind: "generation", job: e.job } : p)) : [...closeText(parts), { kind: "generation", job: e.job }] };
    }
    case "panel": {
      const panel: TurnPart = { kind: "panel", libraryId: e.libraryId, version: e.version, source: e.source };
      const i = replay ? -1 : parts.findIndex((p) => p.kind === "panel");
      return { ...turn, parts: i < 0 ? [...closeText(parts), panel] : parts.map((p, j) => (j === i ? panel : p)) };
    }
    case "done": {
      const closed = closeText(parts);
      const withAnswer = closed.some((p) => p.kind === "text" && p.text.trim()) || !e.answer.trim() ? closed : [...closed, { kind: "text" as const, text: e.answer, open: false }];
      return { ...turn, status: "done", parts: withAnswer.map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "ok" as const } : p)) };
    }
    case "error":
      return {
        ...turn,
        parts: closeText(parts).map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "error" as const, error: null } : p)),
        status: e.code === "stopped" ? "stopped" : "error",
        error: e.code === "stopped" ? "Stopped." : e.message || (e.code ? ERROR_WORDS[e.code] : null) || "The agent failed.",
        ...(e.code === "timeout" ? { cutOff: true } : {}),
      };
  }
}

const READ_ONLY_TOOLS: ReadonlySet<UiToolName> = new Set<UiToolName>([
  "search_library", "get_item", "list_boards", "get_canvas", "get_selection", "get_card", "get_reference",
  "estimate_generation", "get_generation", "view_items", "view_frame", "get_board", "get_facets", "read_site",
  "search_web_references", "get_canvas_history", "get_app_guide", "report_friction",
]);
const NO_CHANGE = /^(?:removed 0,|card unchanged$|row already gone$)/;

export const savedSteps = (turn: Pick<AssistantTurn, "parts">): string[] =>
  turn.parts.flatMap((p) => (p.kind === "tool" && p.status === "ok" && p.name !== OTHER_TOOL && !READ_ONLY_TOOLS.has(p.name) && !NO_CHANGE.test(p.summary) ? [`${TOOL_LABELS[p.name]}: ${toolSummaryText(p)}`] : []));

export const CONTINUE_MESSAGE = "Continue where you stopped.";

export function finishTurn(turn: AssistantTurn, how: "ended" | "stopped" | { error: string }): AssistantTurn {
  if (turn.status !== "running") return turn;
  const parts = closeText(turn.parts).map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "error" as const, error: null } : p));
  if (how === "stopped") return { ...turn, parts, status: "stopped", error: "Stopped." };
  if (how === "ended") return { ...turn, parts, status: "error", error: turnText(turn).trim() ? "The reply was interrupted." : "The agent stopped without an answer." };
  return { ...turn, parts, status: "error", error: how.error };
}

export function turnsFromMessages(messages: ChatMessage[]): Turn[] {
  return messages.map((m): Turn => {
    if (m.role === "user") return { id: m.id, role: "user", text: m.text, context: m.context };
    let t: AssistantTurn = { ...newAssistantTurn(m.id), conversationId: m.conversationId };
    for (const e of m.events) if (e.type !== "text_delta" && e.type !== "text" && e.type !== "done") t = reduceEvent(t, e, true);
    if (m.text.trim()) t = { ...t, parts: [...closeText(t.parts), { kind: "text", text: m.text, open: false }] };
    return t.status === "running" ? { ...t, status: "done", parts: t.parts.map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "ok" as const } : p)) } : t;
  });
}

export const turnText = (t: AssistantTurn) => t.parts.filter((p): p is Extract<TurnPart, { kind: "text" }> => p.kind === "text").map((p) => p.text).join("\n\n");
