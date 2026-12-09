"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * Chat pieces of the agent dock, shared by the canvas and library (owner: Agent-B). Port of the behaviour of
 * morphic-studio-clone ChatPanel.svelte + CopilotThread.svelte: streaming text, one muted line per tool call, small
 * cards for estimates (with Run: the agent never starts a generation itself) and generations, the model picker
 * (GET /api/agent/models; a model that cannot run here is disabled with its reason; kept per scope), the model and
 * inspiration chip on each answer, and the conversation list of the scope. Agent text is Markdown rendered as data
 * (no raw HTML). The dock shell (dock/DockShell.tsx) lays these out; the activity row (matrix mark + verb) is the last
 * row of the thread while a run goes on (dock.md §4).
 */
import {
  AGENT_DEFAULT_MODEL,
  AGENT_MODEL_REGISTRY,
  AgentModelSchema,
  PAID_RUN_OFF_MESSAGE,
  scopeKey,
  type AgentModelInfo,
  type AgentScope,
  type Conversation,
  type GenEstimate,
  type GenEstimateRequest,
  type GenJob,
} from "@stash/schema";
import { Cable, Check, ChevronDown, History, Loader2, MessageSquarePlus, Pin, PinOff, TriangleAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import Link from "@/lib/auth/scoped-link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useMoreBelow } from "@/canvas/useEdgeFade";
import { Markdown } from "@/kinds/shared/ui";
import { beatSheetFromMessage, userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { GeneratedBlock, PanelAnswer } from "@/genui";
import { cn } from "@/lib/cn";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";
import { AgentHttpError, getConversation, listConversations, listModels } from "./client";
import { choiceLine, RightsChip } from "./EstimateConfirm";
import { GenOptionsControls } from "./GenOptionsControls";
import { choiceOf, resolveChoice, useGenOptions } from "./genOptions";
import { MatrixMark } from "./dock/MatrixMark";
import { loadConversation, setModel, useChatSession } from "./store";
import { ChargeNotice } from "./ChargeNotice";
import {useAgentCapabilities} from "./capabilities";
import { useGeneration } from "./useGeneration";
import { ToolResultCards } from "./thread/actions";
import { GEN_ERROR_WORDS, inspirationText, isMockJob, modelLabel, TOOL_LABELS, toolSummaryText, turnsFromMessages, type AssistantTurn, type Turn, type TurnPart } from "./thread";

/** Until GET /api/agent/models answers (or when it cannot), the registry is shown with every model enabled. */
const REGISTRY_FALLBACK: AgentModelInfo[] = AGENT_MODEL_REGISTRY.map((m) => ({
  id: m.id,
  label: m.label,
  provider: m.provider,
  runner: m.runner,
  vision: m.vision,
  default: m.id === AGENT_DEFAULT_MODEL,
  available: true,
  reason: null,
}));

export interface ChatController {
  session: ReturnType<typeof useChatSession>;
  draft: string;
  setDraft: (v: string) => void;
  view: "thread" | "history";
  setView: (v: "thread" | "history") => void;
  convs: Conversation[] | null;
  historyNote: string | null;
  models: AgentModelInfo[];
  loadList: (signal?: AbortSignal) => Promise<void>;
  openConversation: (c: Conversation) => Promise<void>;
  /** The last thing the person sent in this scope (↑ in an empty composer recalls it). */
  lastSent: string | null;
}

/**
 * Chat state of one scope for the dock (owner: Agent-B). Nothing is fetched until `active` turns true (the dock opened
 * once): then the conversation list of the scope, and which models can run here.
 */
export function useChatController(scope: AgentScope, active: boolean): ChatController {
  const session = useChatSession(scope);
  const key = scopeKey(scope);
  const [draft, setDraft] = useState("");
  const [view, setView] = useState<"thread" | "history">("thread");
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [historyNote, setHistoryNote] = useState<string | null>(null);
  const [models, setModels] = useState<AgentModelInfo[]>(REGISTRY_FALLBACK);

  // Conversations of this scope: loaded when the panel opens (never on page mount), quiet while the route is missing.
  const loadList = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await listConversations(key, signal);
      if (!signal?.aborted) {
        setConvs(list);
        setHistoryNote(null);
      }
    } catch (e) {
      if (signal?.aborted) return;
      setConvs([]);
      setHistoryNote(e instanceof AgentHttpError && e.unavailable ? "Chat history is not available yet." : "Chat history could not be loaded.");
    }
  }, [key]);
  useEffect(() => {
    if (!active) return;
    const c = new AbortController();
    void loadList(c.signal);
    return () => c.abort();
  }, [loadList, active]);
  // A finished run may have created a conversation: refresh the list once it ends.
  const wasBusy = useRef(session.busy);
  useEffect(() => {
    if (wasBusy.current && !session.busy && active) void loadList();
    wasBusy.current = session.busy;
  }, [session.busy, loadList, active]);

  // Which models can run on this machine now (CLI installed, signed in).
  useEffect(() => {
    if (!active) return;
    const c = new AbortController();
    listModels(c.signal)
      .then((m) => !c.signal.aborted && m.length && setModels(m))
      .catch(() => undefined);
    return () => c.abort();
  }, [active]);

  // Only the newest click may load: a slow answer for an earlier conversation must not replace a later one.
  const opening = useRef(0);
  const openConversation = useCallback(
    async (c: Conversation) => {
      if (session.busy) return;
      const ticket = ++opening.current;
      try {
        const r = await getConversation(c.id);
        if (ticket !== opening.current) return;
        loadConversation(scope, c.id, turnsFromMessages(r.messages));
        setView("thread");
      } catch (e) {
        if (ticket !== opening.current) return;
        setHistoryNote(e instanceof AgentHttpError ? e.message : "That chat could not be opened.");
      }
    },
    [scope, session.busy],
  );

  // Recall brings back the last typed message; a beat sheet message is data for the agent, not text to edit (3z W8).
  const lastSent = [...session.turns].reverse().flatMap((t) => (t.role === "user" && !beatSheetFromMessage(t.text) ? [t.text] : []))[0] ?? null;
  return { session, draft, setDraft, view, setView, convs, historyNote, models, loadList, openConversation, lastSent };
}

const iconBtn =
  "grid size-8 shrink-0 place-items-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:opacity-35 disabled:hover:bg-transparent max-sm:size-11";

/** The expanded panel's header (§4): scope stub, History, New chat, Pin or Unpin, Collapse. */
export function ThreadHeader({
  scope,
  title,
  ctl,
  onNew,
  pin,
  onCollapse,
}: {
  scope: AgentScope;
  title: string;
  ctl: ChatController;
  onNew: () => void;
  /** Absent where pinning is not offered (390, library). */
  pin?: { pinned: boolean; toggle: () => void };
  onCollapse?: () => void;
}) {
  const ids = useId();
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-gray-800 pr-1.5 pl-3 max-sm:h-14">
      <h2 className="min-w-0 flex-1 truncate text-xs font-medium text-gray-300" id={`${ids}-title`} data-testid="agent-scope">
        {title}
      </h2>
      <button
        type="button"
        data-testid="agent-history"
        aria-label={ctl.view === "history" ? "Back to chat" : "Chat history"}
        title={ctl.view === "history" ? "Back to chat" : "Chat history"}
        aria-pressed={ctl.view === "history"}
        onClick={() => {
          ctl.setView(ctl.view === "history" ? "thread" : "history");
          void ctl.loadList();
        }}
        className={cn(iconBtn, ctl.view === "history" && "bg-gray-800 text-white")}
      >
        <History className="size-4" aria-hidden />
      </button>
      <button type="button" data-testid="agent-new-chat" aria-label="New chat" title="New chat" onClick={onNew} className={iconBtn}>
        <MessageSquarePlus className="size-4" aria-hidden />
      </button>
      {process.env.NEXT_PUBLIC_STASH_ENABLE_BYOA === "1" && <ScopedAnchor data-testid="agent-connect-own" href={scope.type === "canvas" ? `/connect-agents?canvas=${encodeURIComponent(scope.canvasId)}` : "/connect-agents"} aria-label="Connect your own agent" title="Connect your own agent" className={iconBtn}><Cable className="size-4" aria-hidden /></ScopedAnchor>}
      {pin ? (
        <button
          type="button"
          data-testid="agent-pin"
          aria-label={pin.pinned ? "Unpin from the side" : "Pin to the side"}
          title={pin.pinned ? "Unpin" : "Pin to the side"}
          aria-pressed={pin.pinned}
          onClick={pin.toggle}
          className={iconBtn}
        >
          {pin.pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
        </button>
      ) : null}
      {onCollapse ? (
        <button type="button" data-testid="agent-dock-close" aria-label="Collapse chat" title="Collapse (Esc)" onClick={onCollapse} className={iconBtn}>
          <ChevronDown className="size-4" aria-hidden />
        </button>
      ) : null}
    </header>
  );
}

/** The thread (or the history list) with the activity row last, following the stream with scrollTop (no smooth). */
export function ThreadBody({ scope, ctl, suggestions, onSend, reduced }: { scope: AgentScope; ctl: ChatController; suggestions: readonly string[]; onSend: (text: string) => void; reduced: boolean }) {
  const { session, view } = ctl;
  const send = onSend;
  // The bottom fade follows scroll, resize and new content (review design/1d NIT 22), not only scroll.
  const { ref: scroller, el: scrollEl, more } = useMoreBelow<HTMLDivElement>();
  // And a top fade once the thread is scrolled, so old turns do not hard-cut under the header (review NIT 22).
  const [above, setAbove] = useState(false);
  useEffect(() => {
    if (!scrollEl) return;
    const update = () => setAbove(scrollEl.scrollTop > 1);
    update();
    scrollEl.addEventListener("scroll", update, { passive: true });
    return () => scrollEl.removeEventListener("scroll", update);
  }, [scrollEl]);
  const last = session.turns[session.turns.length - 1];
  const lastSig = last ? `${last.id}:${last.role === "assistant" ? `${last.status}:${last.parts.length}:${last.parts.at(-1)?.kind === "text" ? (last.parts.at(-1) as { text: string }).text.length : 0}` : ""}` : "";
  useEffect(() => {
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  }, [lastSig, view, scrollEl]);
  const activity = activityOf(session.turns);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4"
        data-testid="agent-messages"
        data-scope={scopeKey(scope)}
      >
        {view === "history" ? (
          <ConversationList convs={ctl.convs} note={ctl.historyNote} activeId={session.conversationId} busy={session.busy} onOpen={(c) => void ctl.openConversation(c)} />
        ) : session.turns.length ? (
          <PanelAnswer.Provider value={session.busy ? null : send}>
            <ol className="flex flex-col gap-5 py-4" aria-busy={session.busy || undefined} data-testid="agent-thread" role="log">
              {session.turns.map((t) => (
                <li key={t.id}>
                  <TurnView turn={t} />
                </li>
              ))}
              {/* The one busy indicator, always the last row; it keeps the meta row's height so finishing does not nudge the scroll. */}
              <li aria-hidden={!session.busy || undefined} className="h-5">
                {session.busy ? <ActivityRow activity={activity} reduced={reduced} /> : null}
              </li>
            </ol>
          </PanelAnswer.Provider>
        ) : (
          <Empty convs={ctl.convs} suggestions={suggestions} onSuggest={(s) => send(s)} onOpen={(c) => void ctl.openConversation(c)} busy={session.busy} />
        )}
      </div>
      {above ? <div aria-hidden data-testid="agent-messages-fade-top" className="pointer-events-none absolute inset-x-0 top-0 h-3 bg-gradient-to-b from-[rgb(21_21_21)] to-transparent" /> : null}
      {more ? <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-3 bg-gradient-to-t from-[rgb(21_21_21)] to-transparent" /> : null}
    </div>
  );
}

/** The model picker and the spend switch (tray controls row). */
export function ModelPicker({ scope, ctl }: { scope: AgentScope; ctl: ChatController }) {
  const { session, models } = ctl;
  const chosen = models.find((m) => m.id === session.model);
  return (
    <label className="relative inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-gray-300 hover:text-white max-sm:h-11">
      <span className="sr-only">Model</span>
      <select
        data-testid="agent-model"
        aria-label="Model"
        value={session.model}
        disabled={session.busy}
        title={chosen?.available === false ? (chosen.reason ?? "Not available") : "Model for the next message"}
        onChange={(e) => {
          const m = AgentModelSchema.safeParse(e.target.value);
          if (m.success) setModel(scope, m.data);
        }}
        className="max-w-36 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-4 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] disabled:cursor-not-allowed max-sm:min-h-11"
      >
        {models.map((m) => (
          <option key={m.id} value={m.id} disabled={!m.available} title={m.reason ?? undefined}>
            {m.available ? m.label : `${m.label} (${m.reason ?? "not available"})`}
          </option>
        ))}
      </select>
      {/* A select reads as one only with its chevron (review design/1d NIT 20). */}
      <ChevronDown data-testid="agent-model-chevron" className="pointer-events-none absolute right-2 size-3.5 text-gray-400" aria-hidden />
    </label>
  );
}

/** What the run is doing now: the verb of the running tool, the last finished tool line, the step count, places. */
export interface Activity {
  verb: string;
  pattern: "think" | "read" | "place";
  toolLine: string | null;
  steps: { done: number; total: number } | null;
  placed: number;
  /** Canvas node ids the placements made, from each result's structured `items[].nodeIds` (threads stored before items carried them fall back to the old `placed node <id>` line). */
  placedIds: string[];
}

/** Legacy only: stored threads from before place_item results carried `items[].nodeIds`. */
const PLACED_NODE = /^placed node ([A-Za-z0-9_:-]{1,100})$/;

const ING: Record<string, string> = { Set: "Setting", Lay: "Laying", Get: "Getting" };
function ing(word: string): string {
  if (ING[word]) return ING[word]!;
  if (word.endsWith("e") && !word.endsWith("ee")) return `${word.slice(0, -1)}ing`;
  return `${word}ing`;
}
const READS = /^(search_|get_|list_|view_|read)/;
const PLACES = /^(place_|move_|resize_|explode_|create_|remove_|add_|layout_|set_|apply_|compose_)/;

export function activityOf(turns: readonly Turn[]): Activity {
  const turn = [...turns].reverse().find((t): t is AssistantTurn => t.role === "assistant");
  const tools = (turn?.parts ?? []).filter((p): p is Extract<TurnPart, { kind: "tool" }> => p.kind === "tool");
  const running = [...tools].reverse().find((p) => p.status === "running");
  const finished = tools.filter((p) => p.status !== "running");
  const lastDone = finished.at(-1);
  const placedTools = tools.filter((p) => p.name === "place_item" && p.status === "ok");
  const placed = placedTools.length;
  const placedIds = placedTools.flatMap((p) => {
    const ids = p.items?.flatMap((i) => i.nodeIds ?? []) ?? [];
    return ids.length ? ids : (PLACED_NODE.exec(p.summary)?.[1] ?? []);
  });
  let verb = "Thinking";
  let pattern: Activity["pattern"] = "think";
  if (running) {
    const [first, ...rest] = TOOL_LABELS[running.name].split(" ");
    verb = [ing(first!), ...rest.map((w) => w.toLowerCase())].join(" ");
    pattern = READS.test(running.name) ? "read" : PLACES.test(running.name) ? "place" : "think";
  }
  return {
    verb,
    pattern,
    toolLine: lastDone ? [TOOL_LABELS[lastDone.name], toolSummaryText(lastDone)].filter(Boolean).join(" · ") : null,
    steps: tools.length ? { done: finished.length, total: tools.length } : null,
    placed,
    placedIds,
  };
}

/** Coalesce a fast-changing value to at most one change per `ms` (verb swaps, §7). */
export function useCoalesced<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    if (value === shown) return;
    const wait = Math.max(0, last.current + ms - Date.now());
    const t = setTimeout(() => {
      last.current = Date.now();
      setShown(value);
    }, wait);
    return () => clearTimeout(t);
  }, [value, shown, ms]);
  return shown;
}

/** The mark plus the shimmering verb; the verb crossfades with a 2px blur (160ms), at most every 400ms. */
export function ActivityRow({ activity, reduced, className }: { activity: Activity; reduced: boolean; className?: string }) {
  const verb = useCoalesced(activity.verb, 400);
  return (
    <p data-testid="agent-activity" className={cn("flex h-5 items-center gap-2 text-sm", className)}>
      <MatrixMark pattern={activity.pattern} reduced={reduced} size={16} />
      <Verb text={verb} reduced={reduced} />
    </p>
  );
}

export function Verb({ text, reduced }: { text: string; reduced: boolean }) {
  return (
    <span className="relative inline-grid min-w-0">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={text}
          data-testid="agent-verb"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4, filter: "blur(2px)" }}
          animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, filter: "blur(0px)", backgroundPosition: ["100% 0%", "-100% 0%"] }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4, filter: "blur(2px)" }}
          transition={reduced ? { duration: 0.12, ease: "linear" } : { duration: 0.16, ease: [0.23, 1, 0.32, 1], backgroundPosition: { duration: 1.6, ease: "linear", repeat: Infinity } }}
          className={cn("truncate", reduced ? "text-gray-300" : "bg-clip-text text-transparent")}
          style={reduced ? undefined : { backgroundImage: "linear-gradient(90deg, #9b9b9b 0%, #9b9b9b 35%, #fdfdfd 50%, #9b9b9b 65%, #9b9b9b 100%)", backgroundSize: "200% 100%" }}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

function Empty({
  convs,
  suggestions,
  onSuggest,
  onOpen,
  busy,
}: {
  convs: Conversation[] | null;
  suggestions: readonly string[];
  onSuggest: (s: string) => void;
  onOpen: (c: Conversation) => void;
  busy: boolean;
}) {
  return (
    <div className="flex min-h-full flex-col justify-end gap-6 py-6" data-testid="agent-empty">
      <div>
        <p className="text-sm font-medium text-white">Ask the agent</p>
        <p className="mt-1 text-sm text-muted-foreground">It sees your selection and your library, and can place, arrange and remix.</p>
      </div>
      {suggestions.length ? (
        <ul className="flex flex-wrap items-start gap-2">
          {suggestions.map((s) => (
            <li key={s}>
              <button type="button" data-testid="agent-suggestion" onClick={() => onSuggest(s)} className="inline-flex min-h-8 items-center rounded-full border border-border px-3 py-1 text-left text-sm text-gray-300 transition-colors duration-over hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:min-h-11">
                {s}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {convs?.length ? (
        <div>
          <p className="mb-1 text-xs text-muted-foreground">Recent</p>
          <ConversationList convs={convs.slice(0, 5)} note={null} activeId={null} busy={busy} onOpen={onOpen} compact />
        </div>
      ) : null}
    </div>
  );
}

function ConversationList({
  convs,
  note,
  activeId,
  busy,
  onOpen,
  compact = false,
}: {
  convs: Conversation[] | null;
  note: string | null;
  activeId: string | null;
  busy: boolean;
  onOpen: (c: Conversation) => void;
  compact?: boolean;
}) {
  if (!convs) return <p className="py-5 text-xs text-muted-foreground">Loading chats…</p>;
  if (!convs.length) return <p className="py-5 text-xs text-muted-foreground" data-testid="agent-history-empty">{note ?? "No earlier chats here."}</p>;
  return (
    <ul className={cn("flex flex-col", !compact && "py-3")} data-testid="agent-conversations">
      {convs.map((c) => (
        <li key={c.id}>
          <button
            type="button"
            data-testid="agent-conversation"
            data-conversation-id={c.id}
            disabled={busy}
            aria-current={c.id === activeId || undefined}
            onClick={() => onOpen(c)}
            className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left text-sm max-sm:min-h-11 text-gray-200 transition-colors duration-over hover:bg-gray-900 disabled:opacity-50 aria-[current]:bg-gray-900"
          >
            <span className="min-w-0 truncate">{c.title || "Untitled chat"}</span>
            <time className="shrink-0 text-xs text-muted-foreground" dateTime={c.updatedAt}>
              {shortDate(c.updatedAt)}
            </time>
          </button>
        </li>
      ))}
    </ul>
  );
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function TurnView({ turn }: { turn: Turn }) {
  if (turn.role === "user")
    return (
      <div className="flex justify-end pl-12" data-testid="agent-turn-user">
        <p className="max-w-full rounded-2xl bg-gray-800 px-3.5 py-2 text-sm break-words whitespace-pre-wrap text-white">{userMessageLine(turn.text)}</p>
      </div>
    );
  return <AssistantView turn={turn} />;
}

/**
 * The place_item results whose cards repeat cards already shown earlier in the turn (a search result the agent then
 * placed): their tool line stays, their cards do not (review design/1d WARN 15).
 */
export function repeatedPlacements(parts: readonly TurnPart[]): Set<number> {
  const shown = new Set<string>();
  const out = new Set<number>();
  parts.forEach((p, i) => {
    if (p.kind !== "tool" || p.status !== "ok" || !p.items?.length) return;
    if (p.name === "place_item" && p.items.every((it) => shown.has(it.itemId))) out.add(i);
    for (const it of p.items) shown.add(it.itemId);
  });
  return out;
}

function AssistantView({ turn }: { turn: AssistantTurn }) {
  const empty = !turn.parts.some((p) => (p.kind === "text" && p.text) || p.kind === "panel");
  const repeats = repeatedPlacements(turn.parts);
  return (
    <div className="flex flex-col gap-2" data-testid="agent-turn-assistant" data-status={turn.status} data-provider={turn.provider ?? undefined}>
      <TurnMeta turn={turn} />
      {turn.parts.map((p, i) => p.kind === "panel" && (turn.status === "error" || turn.status === "stopped") ? null : (
        <Part key={partKey(p, i)} part={p} live={turn.status === "running" && (p.kind === "panel" || i === turn.parts.length - 1)} hideCards={repeats.has(i)} />
      ))}
      {turn.status === "running" && empty && turn.parts.at(-1)?.kind !== "tool" ? <span className="sr-only">Thinking…</span> : null}
      {turn.error ? (
        <p
          data-testid="agent-turn-error"
          role={turn.status === "error" ? "alert" : undefined}
          className={cn("text-xs", turn.status === "error" ? "text-destructive" : "text-muted-foreground")}
        >
          {turn.error}
        </p>
      ) : null}
    </div>
  );
}

/** The model that answered and what it took as inspiration, in one muted line. */
function TurnMeta({ turn }: { turn: AssistantTurn }) {
  const model = modelLabel(turn);
  const using = inspirationText(turn.inspiration);
  if (!model && !using) return null;
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="agent-turn-meta">
      {model ? <span data-testid="agent-turn-model" className="shrink-0 text-gray-400">{model}</span> : null}
      {model && using ? <span aria-hidden>·</span> : null}
      {using ? (
        <span data-testid="agent-inspiration" className="min-w-0 truncate">
          {using}
        </span>
      ) : null}
    </p>
  );
}

/** What the live region says for the last turn: its answer once it has finished, else nothing. */
export function announcement(turn: Turn | undefined): string {
  if (!turn || turn.role !== "assistant" || turn.status === "running") return "";
  const text = turn.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join(" ").trim();
  const said = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  return turn.status === "done" ? said : [said, turn.error ?? ""].filter(Boolean).join(" ");
}

const partKey = (p: TurnPart, i: number) =>
  p.kind === "tool" ? `tool:${p.callId}` : p.kind === "estimate" ? `est:${p.callId}:${i}` : p.kind === "generation" ? `gen:${p.job.id}` : p.kind === "panel" ? `panel:${i}` : `text:${i}`;

/** One part of an assistant turn (exported for tests). */
export function Part({ part, live, hideCards = false }: { part: TurnPart; live: boolean; hideCards?: boolean }) {
  switch (part.kind) {
    case "text":
      return (
        <div data-testid="agent-answer" data-open={part.open || undefined} className="text-sm leading-[22px] text-gray-200 [&_p]:text-gray-200">
          <Markdown>{part.text}</Markdown>
        </div>
      );
    case "tool": {
      const webSet = part.name === "search_web_references" && part.status === "ok" ? setIdOfSummary(part.summary) : null;
      const words = toolSummaryText(part);
      const line = (
        <p data-testid="agent-tool-line" data-tool={part.name} data-status={part.status} className="flex min-w-0 items-center gap-2 text-xs text-gray-400">
          <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden>
            {part.status === "running" ? (
              <Loader2 className={cn("size-3.5", live && "animate-spin motion-reduce:animate-none")} />
            ) : part.status === "ok" ? (
              <Check className="size-3.5" />
            ) : (
              <TriangleAlert className="size-3.5 text-destructive" />
            )}
          </span>
          <span className="sr-only">{part.status === "running" ? "Running:" : part.status === "ok" ? "Done:" : "Failed:"}</span>
          <span className="shrink-0 text-gray-300">{TOOL_LABELS[part.name]}</span>
          {words ? (
            <span className="min-w-0 truncate" title={words}>
              {words}
            </span>
          ) : null}
        </p>
      );
      const cards = !hideCards && part.status === "ok" && part.items?.length ? <ToolResultCards items={part.items} label={`${TOOL_LABELS[part.name]} results`} /> : null;
      return webSet || cards ? (
        <div className="flex flex-col gap-2">
          {line}
          {webSet ? <WebRefGrid setId={webSet} /> : null}
          {cards}
        </div>
      ) : (
        line
      );
    }
    case "estimate":
      return <EstimateCard estimate={part.estimate} request={part.request} live={live} />;
    case "generation":
      return <GenerationCard job={part.job} />;
    case "panel":
      return <GeneratedBlock libraryId={part.libraryId} version={part.version} source={part.source} live={live} />;
  }
}

/**
 * An estimate the agent asked for (Neon review BLOCK 2): provider, model and level, credits, cap headroom and the media
 * that leave the machine with their rights. The agent never starts a generation; Run posts the priced request with
 * maxCredits = the estimate, once (useGeneration holds a lock). A changed price estimates again and shows the new numbers.
 * G1: the model menu and level sliders re-price the card (Run off until the new price lands). A card that streamed in
 * this session runs on its own estimate; a card from history, or one whose re-price failed, prices again on the first
 * click and runs on the second.
 */
function EstimateCard(props:{estimate:GenEstimate;request?:GenEstimateRequest;live?:boolean}){
  const {generation}=useAgentCapabilities();
  if(!generation)return <div data-testid="agent-estimate-card" className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs">
    Estimate · {props.estimate.credits} credits · Image generation is unavailable in this mode.
  </div>;
  return <ActiveEstimateCard {...props}/>;
}
function ActiveEstimateCard({ estimate, request, live = false }: { estimate: GenEstimate; request?: GenEstimateRequest; live?: boolean }) {
  const gen = useGeneration();
  const options = useGenOptions();
  const { flow } = gen;
  // Set once: a card loaded from history never counts as live, even while a later turn runs.
  // Once Run was pressed the card's own estimate is used up: after an error or a held start it prices again first.
  const [fresh, setFresh] = useState(live);
  const e = (flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale" || flow.phase === "held") && flow.estimate ? flow.estimate : estimate;
  const stale = flow.phase === "stale";
  const idle = flow.phase === "idle" || flow.phase === "confirm" || flow.phase === "error" || stale;
  const job = flow.phase === "running" || flow.phase === "done" ? flow.job : null;
  const req = flow.phase === "confirm" || flow.phase === "stale" || flow.phase === "starting" ? flow.req : request;
  const mode = request?.mode ?? "generate";
  const status =
    flow.phase === "estimating"
      ? "Checking the price again"
      : flow.phase === "confirm"
        ? flow.note
        : stale
          ? (flow.error ?? "Checking the price for this choice")
          : flow.phase === "starting"
            ? "Starting"
            : flow.phase === "error" || flow.phase === "held"
              ? flow.message
              : job
                ? job.status === "success"
                  ? isMockJob(job)
                    ? "Placeholder made (mock provider, not a real image)"
                    : "Image ready"
                  : job.status === "failure"
                    ? job.errorCode
                      ? GEN_ERROR_WORDS[job.errorCode]
                      : "Failed"
                    : "Generating"
                : null;
  // Run on the estimate on screen only when it is known good: a confirmed re-price, or this session's own estimate.
  const onRun = () => {
    if (!request) return;
    if (flow.phase === "confirm") return void gen.run();
    if (flow.phase === "idle" && fresh) {
      setFresh(false);
      return void gen.start(request, estimate);
    }
    void gen.ask(req ?? request);
  };
  const runs = flow.phase === "confirm" || (flow.phase === "idle" && fresh);
  // Paid Run is off in this build: the price can still be checked, Run cannot be pressed.
  const paidOff = options?.paidRun === false;
  const runLabel = runs ? `Run · ${e.credits} ${e.credits === 1 ? "credit" : "credits"}` : "Check price";
  return (
    <div data-testid="agent-estimate-card" className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs">
      <p data-stale={stale || undefined} className={cn("text-gray-200", stale && "opacity-50")}>
        Estimate · {e.credits} {e.credits === 1 ? "credit" : "credits"} · {e.spentToday} of {e.dailyCap} spent today, {Math.max(0, e.dailyCap - e.spentToday)} left
      </p>
      <p data-testid="agent-estimate-choice" className="mt-0.5 text-muted-foreground">
        {e.provider} · {choiceLine(e, options)}
        {e.livePrice === false ? " · fixed price" : ""}
        {e.allowed ? "" : ` · not allowed: ${e.reason ?? "over the cap"}`}
      </p>
      {request && options && req && idle ? (
        <GenOptionsControls
          options={options}
          mode={mode}
          value={resolveChoice(options, mode, choiceOf(req, stale || flow.phase === "error" ? null : e))}
          onChange={(c) => gen.change({ ...req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined }, e)}
          className="mt-2"
        />
      ) : null}
      {e.sendsMedia.length ? (
        <ul className="mt-2 flex flex-col gap-1">
          {e.sendsMedia.map((m) => (
            <li key={`${m.itemId}:${m.part ?? ""}`} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-gray-300">Sends {m.title.trim() || "an untitled item"}</span>
              <RightsChip use={m.rightsUse} commercialUse={m.commercialUse} />
            </li>
          ))}
        </ul>
      ) : null}
      {request && paidOff && idle ? (
        <p data-testid="paid-run-off" role="status" className="mt-2 text-muted-foreground">
          {PAID_RUN_OFF_MESSAGE}
        </p>
      ) : null}
      {request ? (
        <div className="mt-2 flex items-center justify-end gap-2">
          {status ? (
            <p data-testid="agent-estimate-status" role="status" className={cn("min-w-0 flex-1 text-muted-foreground", flow.phase === "held" ? "text-amber-200" : "truncate")}>
              {status}
            </p>
          ) : null}
          {job ? <ChargeNotice job={job} className="shrink-0" /> : null}
          {flow.phase === "held" ? (
            <button
              type="button"
              data-testid="generation-held-clear"
              onClick={gen.clearHeld}
              className="inline-flex h-8 shrink-0 items-center rounded-full bg-gray-800 px-3 text-white hover:bg-gray-700 max-sm:h-11"
            >
              I checked
            </button>
          ) : job?.status === "success" ? (
            <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="agent-generation-open" className="shrink-0 rounded-full bg-gray-800 px-3 py-1.5 text-white hover:bg-gray-700">
              Open
            </Link>
          ) : idle ? (
            <button
              type="button"
              data-testid="agent-estimate-run"
              disabled={stale || (runs && (!e.allowed || paidOff))}
              onClick={onRun}
              className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground max-sm:h-11"
            >
              {runLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function GenerationCard({ job }: { job: GenJob }) {
  const running = job.status === "initiated" || job.status === "in_progress";
  // The mock provider draws a flat colour, not an image (dock intent decision 2): say so.
  const mock = isMockJob(job);
  return (
    <div data-testid="agent-generation-card" data-status={job.status} data-placeholder={mock} className="flex items-center gap-2.5 rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs">
      {running ? <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden /> : null}
      <div className="min-w-0 flex-1">
        <p className="text-gray-200">
          {job.mode === "remix" ? "Remix" : "Image"} ·{" "}
          {running ? "Generating" : job.status === "success" ? (mock ? "Placeholder (mock provider, not a real image)" : "Ready") : job.errorCode ? GEN_ERROR_WORDS[job.errorCode] : "Failed"}
        </p>
        <p className="truncate text-muted-foreground" title={job.prompt}>
          {job.prompt}
        </p>
        {/* G-A6: the provider charged more than the approved estimate; the ledger counts the charge. */}
        <ChargeNotice job={job} testId="agent-generation-charged" className="block" />
      </div>
      {job.status === "success" ? (
        <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="agent-generation-open" className="shrink-0 rounded-full bg-gray-800 px-3 py-1.5 text-white hover:bg-gray-700">
          Open
        </Link>
      ) : null}
    </div>
  );
}
