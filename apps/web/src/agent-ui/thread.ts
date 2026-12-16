/**
 * Chat thread state (owner: Agent-B): pure functions from ChatEvents to turns, so the dock and the tests share one
 * reducer. Port of the turn handling in morphic-studio-clone copilot.svelte.ts (CopilotChat.send) and the rendering
 * rules of CopilotThread.svelte: tool calls become one line each (a label and the server's summary, never the raw
 * input), text deltas stream into the open text block, `text` closes it with the full block, `done` adds the answer
 * only when no text arrived.
 */
import {
  AGENT_MODEL_REGISTRY,
  AGENT_PROVIDER_LABELS,
  PAID_RUN_OFF_MESSAGE,
  type AgentContext,
  type AgentFocusScope,
  type AgentInspiration,
  type AgentProvider,
  type AgentToolName,
  type ChatEvent,
  type ChatMessage,
  type GenEstimate,
  type GenEstimateRequest,
  type GenErrorCode,
  type GenJob,
  type ToolResultItem,
  type MotionRenderRef,
} from "@stash/schema";
import { trayLibraryId } from "@/genui/lib/tray/source";

export type TurnPart =
  | { kind: "text"; text: string; open: boolean }
  | {
      kind: "tool";
      callId: string;
      name: UiToolName;
      status: "running" | "ok" | "error";
      summary: string;
      error: string | null;
      /** Result cards from the server (store-resolved items); rendered under the tool line. */
      items?: readonly ToolResultItem[];
      motionRender?: MotionRenderRef;
    }
  /** `request` is what was priced; the card's Run posts it (absent on events stored before the dock intent fix batch). */
  | { kind: "estimate"; callId: string; estimate: GenEstimate; request?: GenEstimateRequest; frameRequest?: GenEstimateRequest }
  | { kind: "generation"; job: GenJob }
  /** A generated panel (OpenUI Lang source for one library); the dock hands it to genui's <GeneratedBlock>. */
  | { kind: "panel"; libraryId: string; version: number; source: string };

export interface UserTurn {
  id: string;
  role: "user";
  text: string;
  context: AgentContext | null;
}
export interface AssistantTurn {
  id: string;
  conversationId?: string;
  runId?: string;
  role: "assistant";
  status: "running" | "done" | "error" | "stopped";
  parts: TurnPart[];
  model: string | null;
  /** From the start event; null on turns stored before the model choice (they were Claude). */
  provider: AgentProvider | null;
  /** What the run took as inspiration (the server's chip); null when not reported. */
  inspiration: AgentInspiration | null;
  error: string | null;
  /** The run was cut off by a time limit (error code timeout): the chat offers Continue (E2). */
  cutOff?: boolean;
  /** Client only. Continue can repeat the original frame restriction even with storage blocked. */
  interruptedFrameId?: string;
}
export type Turn = UserTurn | AssistantTurn;

/**
 * The UI name of a tool this release does not know (a stored event of a later one, S4a-1 decision 7). Never an
 * AgentToolName, so a stored name never indexes TOOL_LABELS; the real name is in the line's summary (review B2).
 */
export const OTHER_TOOL = "(other tool)";
export type UiToolName = AgentToolName | typeof OTHER_TOOL;

const LABELS: Record<UiToolName, string> = {
  [OTHER_TOOL]: "Other tool",
  search_library: "Search library",
  report_friction: "Report friction",
  get_item: "Read item",
  list_boards: "List boards",
  get_canvas: "Read canvas",
  get_selection: "Read selection",
  get_card: "Read card",
  place_item: "Place item",
  move_nodes: "Move layers",
  resize_node: "Resize node",
  explode_node: "Explode node",
  create_section: "Create section",
  update_section: "Update group",
  get_reference: "Read note",
  get_canvas_history: "Read chat history",
  get_app_guide: "Read app guide",
  set_reference: "Pin note",
  remove_nodes: "Remove layers",
  estimate_generation: "Estimate generation",
  generate_image: "Generate image",
  remix_image: "Remix image",
  get_generation: "Check generation",
  view_items: "View items",
  view_frame: "Look at frames",
  get_board: "Read board",
  // Maker layer
  create_frame: "Create frame",
  add_text: "Add text",
  add_layer: "Add layer",
  add_shape: "Add shape",
  add_elements: "Draw elements",
  reorder_layers: "Reorder layers",
  set_style: "Set style",
  set_text: "Set text",
  replace_image: "Replace image",
  add_card: "Add card",
  update_card: "Edit card",
  set_card_row: "Tick row",
  add_card_row: "Add row",
  remove_card_row: "Remove row",
  apply_palette: "Apply palette",
  layout_frame: "Lay out frame",
  get_facets: "Read facets",
  export_frame: "Export frame",
  save_make: "Save to library",
  make_brand_kit: "Make brand kit",
  compose_ad: "Compose ad",
  build_site: "Build site",
  edit_site: "Edit site",
  rebuild_site_section: "Rebuild site section",
  read_site: "Read site",
  change_site: "Change site",
  duplicate_site: "Duplicate site",
  make_clip: "Make clip",
  render_clip: "Render clip",
  apply_recipe: "Apply recipe",
  search_web_references: "Search web references",
  // Wave 3 (make types)
  make_storyboard: "Make storyboard",
  make_app_screens: "Make app screens",
  link_screens: "Link screens",
  animate_nodes: "Animate layers",
  render_motion: "Render motion",
};
/** Present-tense label per tool for the muted tool line (no prototype, so no inherited key reads as a label). */
export const TOOL_LABELS: Readonly<Record<UiToolName, string>> = Object.assign(Object.create(null) as Record<UiToolName, string>, LABELS);

/** Our own failure codes, in words (GEN_ERROR_CODES; never provider text). */
type ToolPart = Extract<TurnPart, { kind: "tool" }>;

/**
 * The tool line's words, never a raw id (WARN 7). A placement names the item ("Placed Web page design"); the web
 * reference set id is stripped (the grid reads it from the raw summary); threads stored before the runner dropped
 * ids ("placed node <uuid>", "item <id>", "section <id>", "job <id> <status>") are reworded the same way.
 */
export function toolSummaryText(part: Pick<ToolPart, "name" | "summary" | "error" | "items">): string {
  if (part.error) return part.error;
  const s = part.summary;
  switch (part.name) {
    case "place_item": {
      if (!/^placed\b/.test(s)) return s;
      const title = part.items?.[0]?.title.trim();
      return title ? `Placed ${title}` : "Placed on the canvas";
    }
    case "search_web_references":
      return s.replace(/,\s*set (?:wr_[0-9a-f]{16}|\?)$/, "");
    case "build_site":
    case "edit_site":
    case "rebuild_site_section":
    case "change_site":
    case "duplicate_site":
      // The runner records the built make in this line (dock intent decision 4); the id is not for the user.
      return s.replace(/, make [A-Za-z0-9_-]{1,100}$/, "");
    case "get_item": {
      const m = /^item \S+( with doc)?$/.exec(s);
      return m ? `1 item${m[1] ?? ""}` : s;
    }
    case "create_section":
      return /^section \S+$/.test(s) ? "section added" : s;
    case "generate_image":
    case "remix_image":
    case "get_generation": {
      const m = /^job \S+ (\S+)$/.exec(s);
      return m ? `job ${m[1]}` : s;
    }
    default:
      return s;
  }
}

/** A result of the mock image provider: a flat placeholder, never a real image (dock intent decision 2). */
export const isMockJob = (job: { provider: string }) => job.provider === "mock";

export const GEN_ERROR_WORDS: Record<GenErrorCode, string> = {
  cap_exceeded: "Today's generation cap is reached",
  estimate_changed: "The price changed; estimate again",
  provider_auth: "The image provider is not signed in",
  provider_credits: "The image provider is out of credits",
  provider_rejected: "The image provider refused this prompt",
  provider_timeout: "The image provider timed out",
  provider_error: "The image provider failed",
  bad_result: "The provider returned an unusable image",
  source_not_found: "A source image could not be found",
  source_not_image: "A source is not an image",
  references_unsupported: "This image provider cannot use reference images",
  canceled: "Canceled",
  internal: "Something went wrong on this machine",
  paid_run_off: PAID_RUN_OFF_MESSAGE.replace(/\.$/, ""), // words() adds the full stop
};

const ERROR_WORDS: Record<string, string> = {
  busy: "The agent is still answering in this chat.",
  bad_input: "The message could not be sent.",
  not_found: "That conversation no longer exists.",
  tool_violation: "The agent stopped: it was offered tools it may not use.",
  agent_error: "The agent failed.",
  timeout: "The agent took too long and was stopped.",
  stopped: "Stopped.",
  spawn_failed: "The agent could not start on this machine.",
  too_large: "The answer was too large and was cut off.",
};

export const newAssistantTurn = (id: string): AssistantTurn => ({
  id,
  role: "assistant",
  status: "running",
  parts: [],
  model: null,
  provider: null,
  inspiration: null,
  error: null,
});

/**
 * The words for a canvas selection (W1-D), shared by the composer chip and the turn line:
 *   one frame        "Frame: Spring ad · 3 layers" ("1 layer", "no layers"), plus " · +2 selected" for other nodes
 *   several frames   "3 frames · 7 layers" (no layer sum past the listed frames)
 *   through a layer  "Frame: Spring ad · 2 selected"; through a pinned panel "Frame: Spring ad · from a panel"
 *   no frame         "Using 3 selected" (items), else "2 selected · canvas for reference" or "2 selected"
 * `items` counts the selected items, `onCanvas` the canvas items used when the selection holds none. Stale ids never
 * reach here (focusScope returns null and the canvas words apply).
 */
export function scopeText(scope: AgentFocusScope, o: { items: number; onCanvas: number }): string {
  const layers = (n: number) => (n === 0 ? "no layers" : n === 1 ? "1 layer" : `${n} layers`);
  const first = scope.frames[0];
  const name = first?.name || "Untitled";
  if (scope.via === "selected") {
    const head =
      scope.frameCount === 1
        ? `Frame: ${name} · ${layers(first?.layers ?? 0)}`
        : scope.frames.length === scope.frameCount
          ? `${scope.frameCount} frames · ${layers(scope.frames.reduce((s, f) => s + f.layers, 0))}`
          : `${scope.frameCount} frames`;
    return scope.others ? `${head} · +${scope.others} selected` : head;
  }
  // `inside` (fix batch 1): the selected layers of the frame; `others` then counts the nodes outside it. Older records: others only.
  if (scope.via === "child") {
    if (scope.inside === undefined) return `Frame: ${name} · ${scope.others} selected`;
    return scope.others ? `Frame: ${name} · ${scope.inside} selected · +${scope.others} outside` : `Frame: ${name} · ${scope.inside} selected`;
  }
  if (scope.via === "panel") return `Frame: ${name} · from a panel`;
  if (o.items) return `Using ${o.items} selected`;
  return o.onCanvas ? `${scope.others} selected · canvas for reference` : `${scope.others} selected`;
}

/**
 * "Using 12 items on this canvas", "Using 3 selected", "Using board Typography (48)"; with a canvas selection, the
 * scope words (scopeText). Null when nothing is in focus.
 */
export function inspirationText(i: AgentInspiration | null | undefined): string | null {
  if (i?.scope) return scopeText(i.scope, { items: i.source === "selection" ? i.total : 0, onCanvas: i.source === "canvas" ? i.total : 0 });
  if (!i || i.source === "none" || !i.total) return null;
  switch (i.source) {
    case "selection":
    case "items":
      return `Using ${i.total} selected`;
    case "canvas":
      return `Using ${i.total} ${i.total === 1 ? "item" : "items"} on this canvas`;
    case "board":
      return `Using board ${i.boardTitle || "this board"} (${i.total})`;
  }
}

/**
 * "Claude · Opus 5.5"-style label of the model that answered. The arrival tray turn ("Sort recent saves", slice 2F)
 * runs no model, so it shows none.
 */
export function modelLabel(turn: Pick<AssistantTurn, "model" | "provider"> & { parts?: readonly TurnPart[] }): string | null {
  if (!turn.model) return null;
  if (turn.parts?.some((p) => p.kind === "panel" && p.libraryId === trayLibraryId)) return null;
  const entry = AGENT_MODEL_REGISTRY.find((m) => m.id === turn.model);
  const provider = turn.provider ?? entry?.provider ?? null;
  return entry ? entry.label : provider ? `${AGENT_PROVIDER_LABELS[provider]} · ${turn.model}` : turn.model;
}

function closeText(parts: TurnPart[]): TurnPart[] {
  const last = parts[parts.length - 1];
  return last?.kind === "text" && last.open ? [...parts.slice(0, -1), { ...last, open: false }] : parts;
}

/** Apply one event to the running assistant turn (immutable). */
export function applyEvent(turn: AssistantTurn, e: ChatEvent): AssistantTurn {
  return reduceEvent(turn, e, false);
}

function reduceEvent(turn: AssistantTurn, e: ChatEvent, replay: boolean): AssistantTurn {
  const parts = turn.parts;
  const last = parts[parts.length - 1];
  switch (e.type) {
    case "start":
      return { ...turn, runId: e.runId, conversationId: replay ? turn.conversationId : e.conversationId, model: e.model, provider: e.provider ?? null, inspiration: e.inspiration ?? null };
    case "tools":
      return turn;
    case "text_delta":
      if (last?.kind === "text" && last.open) return { ...turn, parts: [...parts.slice(0, -1), { ...last, text: last.text + e.text }] };
      return { ...turn, parts: [...parts, { kind: "text", text: e.text, open: true }] };
    case "text":
      if (last?.kind === "text" && last.open) return { ...turn, parts: [...parts.slice(0, -1), { kind: "text", text: e.text, open: false }] };
      return { ...turn, parts: [...parts, { kind: "text", text: e.text, open: false }] };
    case "tool_call": {
      if (parts.some((p) => p.kind === "tool" && p.callId === e.callId)) return turn;
      const line: TurnPart = { kind: "tool", callId: e.callId, name: e.name, status: "running", summary: "", error: null };
      return { ...turn, parts: [...closeText(parts), line] };
    }
    case "tool_result": {
      const i = parts.findIndex((p) => p.kind === "tool" && p.callId === e.callId);
      const line: TurnPart = {
        kind: "tool",
        callId: e.callId,
        name: e.name,
        status: e.ok ? "ok" : "error",
        summary: e.summary,
        error: e.error,
        ...(e.items?.length ? { items: e.items } : {}),
        ...(e.ok && e.name === "render_motion" && e.motionRender ? { motionRender: e.motionRender } : {}),
      };
      if (i < 0) return { ...turn, parts: [...closeText(parts), line] };
      return { ...turn, parts: parts.map((p, j) => (j === i ? line : p)) };
    }
    case "tool_other": {
      // S4a-1 decision 7: a tool this release does not know (a stored event of a later one). A finished neutral line,
      // never running, labelled "Other tool"; its own name is only in the summary words.
      if (e.phase === "call") return turn;
      const line: TurnPart = {
        kind: "tool",
        callId: e.callId,
        name: OTHER_TOOL,
        status: e.ok === false ? "error" : "ok",
        summary: `Used a tool (${e.name})${e.summary ? `: ${e.summary}` : ""}`,
        error: null,
      };
      const i = parts.findIndex((p) => p.kind === "tool" && p.callId === e.callId);
      if (i < 0) return { ...turn, parts: [...closeText(parts), line] };
      return { ...turn, parts: parts.map((p, j) => (j === i ? line : p)) };
    }
    case "estimate":
      return { ...turn, parts: [...closeText(parts), { kind: "estimate", callId: e.callId, estimate: e.estimate, ...(e.request ? { request: e.request } : {}), ...(e.frameRequest ? { frameRequest: e.frameRequest } : {}) }] };
    case "generation": {
      const i = parts.findIndex((p) => p.kind === "generation" && p.job.id === e.job.id);
      if (i >= 0) return { ...turn, parts: parts.map((p, j) => (j === i ? { kind: "generation", job: e.job } : p)) };
      return { ...turn, parts: [...closeText(parts), { kind: "generation", job: e.job }] };
    }
    case "panel": {
      // A panel-mode run streams snapshots of one card. Persisted events are complete cards.
      const panel: TurnPart = { kind: "panel", libraryId: e.libraryId, version: e.version, source: e.source };
      const index = replay ? -1 : parts.findIndex(p => p.kind === "panel");
      return { ...turn, parts: index < 0 ? [...closeText(parts), panel] : parts.map((part, i) => i === index ? panel : part) };
    }
    case "done": {
      const closed = closeText(parts);
      const hasText = closed.some((p) => p.kind === "text" && p.text.trim());
      const withAnswer = hasText || !e.answer.trim() ? closed : [...closed, { kind: "text" as const, text: e.answer, open: false }];
      return { ...turn, status: "done", parts: withAnswer.map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "ok" as const } : p)) };
    }
    case "error":
      // A call the error cut off never finishes: it fails (never "ok", or a cut-off note would list it as saved).
      return {
        ...turn,
        parts: closeText(parts).map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "error" as const, error: null } : p)),
        status: e.code === "stopped" ? "stopped" : "error",
        error: e.code === "stopped" ? "Stopped." : e.message || (e.code ? ERROR_WORDS[e.code] : null) || "The agent failed.",
        ...(e.code === "timeout" ? { cutOff: true } : {}),
      };
  }
}

/**
 * Tools that only read: they save nothing, so a cut-off turn does not list them as saved work (E2). Unlike the
 * runner's list, `search_web_references` is here: the runner counts it as a write (it spends a search unit and stores
 * its result set), but it saves nothing the person would look for or redo.
 */
const READ_ONLY_TOOLS: ReadonlySet<UiToolName> = new Set<UiToolName>([
  "search_library", "get_item", "list_boards", "get_canvas", "get_selection", "get_card", "get_reference",
  "estimate_generation", "get_generation", "view_items", "view_frame", "get_board", "get_facets", "read_site",
  "search_web_references", "get_canvas_history", "get_app_guide", "report_friction",
]);

/** Finished calls whose own summary says nothing changed (runner `summarize`). */
const NO_CHANGE = /^(?:removed 0,|card unchanged$|row already gone$)/;

/**
 * What a cut-off turn saved (E2): one line per finished tool call that changes something, in the tool line's words
 * ("Generate image: job succeeded"). Reads, calls that changed nothing, a tool this release does not know, and failed
 * or unfinished calls are left out.
 */
export function savedSteps(turn: Pick<AssistantTurn, "parts">): string[] {
  return turn.parts.flatMap((p) =>
    p.kind === "tool" && p.status === "ok" && p.name !== OTHER_TOOL && !READ_ONLY_TOOLS.has(p.name) && !NO_CHANGE.test(p.summary)
      ? [`${TOOL_LABELS[p.name]}: ${toolSummaryText(p)}`]
      : [],
  );
}

/** The message the Continue button sends after a cut-off turn; the server tells the model to check the state first. */
export const CONTINUE_MESSAGE = "Continue where you stopped.";

/** Close a turn whose stream ended: no `done` means the agent stopped without an answer (Morphic's rule). */
export function finishTurn(turn: AssistantTurn, how: "ended" | "stopped" | { error: string }): AssistantTurn {
  if (turn.status !== "running") return turn;
  const parts = closeText(turn.parts).map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "error" as const, error: null } : p));
  if (how === "stopped") return { ...turn, parts, status: "stopped", error: "Stopped." };
  if (how === "ended") return { ...turn, parts, status: "error", error: turnText(turn).trim() ? "The reply was interrupted." : "The agent stopped without an answer." };
  return { ...turn, parts, status: "error", error: how.error };
}

/** Rebuild turns from a stored conversation (GET /api/agent/conversations/:id). */
export function turnsFromMessages(messages: ChatMessage[]): Turn[] {
  return messages.map((m): Turn => {
    if (m.role === "user") return { id: m.id, role: "user", text: m.text, context: m.context };
    let t: AssistantTurn = { ...newAssistantTurn(m.id), conversationId: m.conversationId };
    for (const e of m.events) if (e.type !== "text_delta" && e.type !== "text" && e.type !== "done") t = reduceEvent(t, e, true);
    if (m.text.trim()) t = { ...t, parts: [...closeText(t.parts), { kind: "text", text: m.text, open: false }] };
    return t.status === "running" ? { ...t, status: "done", parts: t.parts.map((p) => (p.kind === "tool" && p.status === "running" ? { ...p, status: "ok" as const } : p)) } : t;
  });
}

/** The answer text of a turn (all its text parts). */
export const turnText = (t: AssistantTurn) =>
  t.parts
    .filter((p): p is Extract<TurnPart, { kind: "text" }> => p.kind === "text")
    .map((p) => p.text)
    .join("\n\n");
