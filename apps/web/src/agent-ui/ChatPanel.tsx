"use client";
import { MotionFullscreen } from "@/maker/motion/Fullscreen";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * Chat pieces of the agent dock, shared by the canvas and library (owner: Agent-B). Port of the behaviour of
 * morphic-studio-clone ChatPanel.svelte + CopilotThread.svelte: streaming text, one muted line per tool call, small
 * cards for estimates (with Run: the agent never starts a generation itself) and generations, the model picker
 * (GET /api/agent/models; a model that cannot run here is disabled with its reason; kept per scope), the model and
 * inspiration chip on each answer, and the conversation list of the scope (W1-C: the header's thread switcher opens it;
 * each row opens, renames or deletes its thread). Agent text is Markdown rendered as data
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
  type ConversationRef,
  type GenEstimate,
  type GenEstimateRequest,
  type GenJob,
} from "@stash/schema";
import { Cable, Check, ChevronDown, History, Loader2, MessageSquarePlus, Pin, PinOff, TriangleAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import Link from "@/lib/auth/scoped-link";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useMoreBelow } from "@/canvas/useEdgeFade";
import { Markdown } from "@/kinds/shared/ui";
import { userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { GeneratedBlock, PanelAnswer } from "@/genui";
import { cn } from "@/lib/cn";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";
import { listModels } from "./client";
import { choiceLine, RightsChip } from "./EstimateConfirm";
import { GenerationResultActions, GenerationSummary, type GenerationResults } from "./GenerationResultActions";
import { historyKey, readHistory, writeHistory, type FollowUp } from "./generation-history";
import { GenOptionsControls } from "./GenOptionsControls";
import { choiceOf, resolveChoice, useGenOptions } from "./genOptions";
import { MatrixMark } from "./dock/MatrixMark";
import { clearUnsent, deleteThread, ensureThreads, getSession, openThread, pendingOp, refreshThreads, renameThread, restoreThread, sendBlocked, setModel, useChatSession, type ChatSession } from "./store";
import { ChargeNotice } from "./ChargeNotice";
import { ConversationList } from "./ConversationList";
import {useAgentCapabilities} from "./capabilities";
import { useGeneration } from "./useGeneration";
import { startKey, useKeyState } from "./key-state";
import { publishCard, runAll, stopRunAll, useRunAll } from "./run-all";
import { runBody } from "./run-body";
import { Collection, NumberBadge } from "./thread/collection";
import { StartWithReply } from "./thread/CollectionBar";
import { ToolResultCards } from "./thread/actions";
import { CONTINUE_MESSAGE, GEN_ERROR_WORDS, inspirationText, isMockJob, modelLabel, savedSteps, TOOL_LABELS, toolSummaryText, type AssistantTurn, type Turn, type TurnPart } from "./thread";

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
  setDraft: Dispatch<SetStateAction<string>>;
  /** A short line over the composer: a refused or returned send, a chat that could not be opened. */
  notice: string | null;
  setNotice: (v: string | null) => void;
  view: "thread" | "history";
  setView: (v: "thread" | "history") => void;
  convs: Conversation[] | null;
  historyNote: string | null;
  models: AgentModelInfo[];
  loadList: () => Promise<void>;
  /** `stale` when refused or replaced (nothing changed). */
  openConversation: (c: Conversation) => Promise<"opened" | "failed" | "stale">;
  renameConversation: (id: string, title: string) => Promise<void>;
  /** True when the server removed it. */
  deleteConversation: (id: string) => Promise<boolean>;
  /** After a failed load: read the failed thread again, or restore when the list itself failed. */
  retry: () => Promise<void>;
  /** The open thread's title, else what the dock shows: loading, failed, or "New chat". */
  threadTitle: string;
  /** The last thing the person sent in this scope (↑ in an empty composer recalls it). */
  lastSent: string | null;
}

/**
 * Chat state of one scope for the dock (owner: Agent-B). Nothing is fetched until `active` turns true (the dock opened
 * once): then the conversation list of the scope (on a canvas also the thread to restore, W1-C), and which models can
 * run here. The list and the thread state live in the session store, so they outlive the dock.
 */
export function useChatController(scope: AgentScope, active: boolean): ChatController {
  const session = useChatSession(scope);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<"thread" | "history">("thread");
  const [models, setModels] = useState<AgentModelInfo[]>(REGISTRY_FALLBACK);

  // Conversations of this scope: loaded when the panel opens (never on page mount), quiet while the route is missing.
  const loadList = useCallback(() => refreshThreads(scope), [scope]);
  const first = useRef(true);
  useEffect(() => {
    if (!active) return;
    // The first open restores (the list comes with it); a first open after the sidebar already showed a thread or
    // New chat uses the list it loaded (W2-4a fix 2, W3); a later mount of the panel refreshes the list.
    if (first.current && session.thread === "idle") void restoreThread(scope);
    else if (first.current) void ensureThreads(scope);
    else void refreshThreads(scope);
    first.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the panel turns active, not on each state change
  }, [scope, active]);
  // A finished run's list refresh is the store's (W2-4a fix 2, R4): one read, open dock or not.

  // Which models can run on this machine now (CLI installed, signed in).
  useEffect(() => {
    if (!active) return;
    const c = new AbortController();
    listModels(c.signal)
      .then((m) => !c.signal.aborted && m.length && setModels(m))
      .catch(() => undefined);
    return () => c.abort();
  }, [active]);

  // One thread operation at a time (fix batch 2): an open asked for while another is pending is refused (`stale`).
  // A failed open goes back to the thread that was open (its draft untouched) and says why (fix batch 1, BLOCK 2).
  const openConversation = useCallback(
    async (c: Conversation) => {
      const r = await openThread(scope, c.id);
      if (r === "stale") return r;
      setView("thread");
      // A failed session says why in the tray (Retry, New chat); a thread that stays open says it over the composer.
      const s = getSession(scope);
      setNotice(r === "failed" && s.thread !== "failed" ? s.threadsNote : null);
      return r;
    },
    [scope],
  );
  const renameConversation = useCallback((id: string, title: string) => renameThread(scope, id, title), [scope]);
  // Deleting the open thread shows New chat; the draft stays in the composer (fix batch 1, WARN 6).
  const deleteConversation = useCallback(
    async (id: string) => {
      const open = getSession(scope).conversationId === id;
      const ok = await deleteThread(scope, id);
      if (ok && open) setView("thread");
      return ok;
    },
    [scope],
  );
  const retry = useCallback(async () => {
    const id = getSession(scope).conversationId;
    if (id) await openThread(scope, id);
    else await restoreThread(scope);
  }, [scope]);
  const threadTitle =
    session.thread === "failed"
      ? "Chat not loaded"
      : session.conversationId
        ? session.frames.find(r => r.conversationId === session.conversationId)?.frame.name || session.threads?.find((c) => c.id === session.conversationId)?.title || "This chat"
        : session.thread === "loading"
          ? "Loading chat…"
          : "New chat";

  // Recall brings back the last typed message; a beat sheet message is data for the agent, not text to edit (3z W8).
  const lastSent = [...session.turns].reverse().flatMap((t) => (t.role === "user" && userMessageLine(t.text) === t.text ? [t.text] : []))[0] ?? null;
  return {
    session,
    draft,
    setDraft,
    notice,
    setNotice,
    view,
    setView,
    convs: session.threads,
    historyNote: session.threadsNote,
    models,
    loadList,
    openConversation,
    renameConversation,
    deleteConversation,
    retry,
    threadTitle,
    lastSent,
  };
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
    <header className="agent-thread-header flex h-11 shrink-0 items-center gap-1 border-b border-gray-800 pr-1.5 pl-3 max-sm:h-14">
      <h2 className="min-w-0 flex-1 text-xs font-medium text-gray-300" id={`${ids}-title`} data-testid="agent-scope">
        {/* The thread switcher (W1-C): the open thread's title; it opens the list of this scope's threads. */}
        <button
          type="button"
          data-testid="agent-thread-title"
          aria-label={`${ctl.threadTitle}, ${title}: ${ctl.view === "history" ? "back to chat" : "switch chat"}`}
          title={ctl.view === "history" ? "Back to chat" : "Switch chat"}
          aria-expanded={ctl.view === "history"}
          onClick={() => {
            ctl.setView(ctl.view === "history" ? "thread" : "history");
            void ctl.loadList();
          }}
          className="-ml-1.5 flex max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 py-1 text-left hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:min-h-11"
        >
          <span className="min-w-0 truncate">{ctl.threadTitle}</span>
          <ChevronDown className={cn("size-3.5 shrink-0 text-gray-500 transition-transform duration-over", ctl.view === "history" && "rotate-180")} aria-hidden />
        </button>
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
export function ThreadBody({ scope, ctl, suggestions, onSend, reduced }: { scope: AgentScope; ctl: ChatController; suggestions: readonly string[]; onSend: (text: string, continuing?: boolean) => void; reduced: boolean }) {
  const { session, view } = ctl;
  const send = onSend;
  const working = session.busy && (!session.frames.some(r => r.live) || session.frames.some(r => r.live && r.conversationId && r.conversationId === session.conversationId));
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
  // `busy` too: Continue mounts under a cut-off turn only once the run has let go of the scope (review WARN 4).
  useEffect(() => {
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  }, [lastSig, view, scrollEl, session.busy]);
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
          <ConversationList
            convs={ctl.convs}
            note={ctl.historyNote}
            activeId={session.conversationId}
            busy={session.busy || !!pendingOp(session)}
            onOpen={(c) => void ctl.openConversation(c)}
            onRename={(id, t) => void ctl.renameConversation(id, t)}
            onDelete={ctl.deleteConversation}
          />
        ) : session.turns.length ? (
          <PanelAnswer.Provider value={session.busy ? null : send}>
            <ol className="flex flex-col gap-5 py-4" aria-busy={working || undefined} data-testid="agent-thread" role="log">
              {session.turns.map((t) => (
                <li key={t.id}>
                  <TurnView
                    turn={t}
                    canvasId={scope.type === "canvas" ? scope.canvasId : undefined}
                    onClearUnsent={session.unsent.some((draft) => draft.user.id === t.id) ? () => clearUnsent(scope, t.id) : undefined}
                    onContinue={continueOffered(session, t) ? () => send(CONTINUE_MESSAGE, true) : undefined}
                  />
                </li>
              ))}
              {/* The one busy indicator, always the last row; it keeps the meta row's height so finishing does not nudge the scroll. */}
              <li aria-hidden={!working || undefined} className="h-5">
                {working ? <ActivityRow activity={activity} reduced={reduced} /> : null}
              </li>
            </ol>
          </PanelAnswer.Provider>
        ) : (
          <Empty convs={ctl.convs} suggestions={suggestions} onSuggest={(s) => send(s)} onOpen={(c) => void ctl.openConversation(c)} busy={session.busy || !!pendingOp(session)} />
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

/**
 * Whether Continue shows under `turn` (E2): the last turn, cut off by a time limit, while nothing runs, no thread
 * operation waits and the thread is not stale (a refused send: another tab may have answered since).
 */
export function continueOffered(s: Pick<ChatSession, "turns" | "busy" | "stale" | "op" | "thread">, turn: Turn): boolean {
  return turn === s.turns.at(-1) && turn.role === "assistant" && !!turn.cutOff && turn.status === "error" && !s.busy && !s.stale && !sendBlocked(s as ChatSession);
}

/** `onContinue`: given when continueOffered; a cut-off turn always says what it saved, and then also offers Continue. */
export function TurnView({ turn, canvasId, onClearUnsent, onContinue }: { turn: Turn; canvasId?: string; onClearUnsent?: () => void; onContinue?: () => void }) {
  if (turn.role === "user")
    return (
      <div className="flex flex-col items-end pl-12" data-testid="agent-turn-user">
        <p className="max-w-full rounded-2xl bg-gray-800 px-3.5 py-2 text-sm break-words whitespace-pre-wrap text-white">{userMessageLine(turn.text)}</p>
        {onClearUnsent ? (
          <button type="button" onClick={onClearUnsent} className="h-7 rounded-full px-2 text-xs text-gray-400 hover:text-white max-sm:h-11">
            Clear unsent message
          </button>
        ) : null}
      </div>
    );
  return <AssistantView canvasId={canvasId} key={turn.conversationId} turn={turn} onContinue={onContinue} />;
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

function AssistantView({ turn, canvasId, onContinue }: { turn: AssistantTurn; canvasId?: string; onContinue?: () => void }) {
  const collection = useContext(Collection);
  const empty = !turn.parts.some((p) => (p.kind === "text" && p.text) || p.kind === "panel");
  const repeats = repeatedPlacements(turn.parts);
  // Count the original estimates in message order, even if a card ran with a re-priced key.
  const [results, setResults] = useState(() => new Map<GenEstimate, GenerationResults>());
  const settled = useCallback((estimate: GenEstimate, result: GenerationResults) => {
    setResults((prev) => new Map(prev).set(estimate, result));
  }, []);
  const cards = turn.parts.flatMap((p) => p.kind === "estimate" && (p.request || p.frameRequest) ? [p.estimate] : []);
  const jobs = cards.flatMap((estimate) => results.get(estimate) ?? []);
  const completed = turn.status !== "running" && cards.length > 1 && jobs.length === cards.length ? jobs : null;
  return (
    <div className="flex flex-col gap-2" data-testid="agent-turn-assistant" data-status={turn.status} data-provider={turn.provider ?? undefined}>
      <TurnMeta turn={turn} />
      {turn.parts.map((p, i) => p.kind === "panel" && (turn.status === "error" || turn.status === "stopped") ? null : (
        <Part canvasId={canvasId} key={partKey(p, i)} part={p} reference={collection?.references?.card(turn, p)} live={turn.status === "running" && (p.kind === "panel" || i === turn.parts.length - 1)} hideCards={repeats.has(i)} conversationId={turn.conversationId} onSettled={settled} />
      ))}
      <RunAllControl parts={turn.parts} completed={completed}>
        {turn.status === "done" && <StartWithReply items={collection?.references?.readyIn(turn) ?? []} />}
      </RunAllControl>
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
      {turn.cutOff && turn.status === "error" ? <CutOffNote turn={turn} onContinue={onContinue} /> : null}
    </div>
  );
}

/** After a run cut off by a time limit: what it saved, in the tool lines' words, and Continue in this chat (E2). */
function CutOffNote({ turn, onContinue }: { turn: AssistantTurn; onContinue?: () => void }) {
  const steps = savedSteps(turn);
  return (
    <div data-testid="agent-cut-off" className="flex flex-col gap-1.5 rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs">
      {steps.length ? (
        <>
          <p className="text-muted-foreground">Saved before it stopped</p>
          <ul className="flex flex-col gap-0.5 text-gray-200">
            {steps.map((s, i) => (
              <li key={i} className="break-words">
                {s}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-muted-foreground">Nothing was saved before it stopped.</p>
      )}
      {onContinue ? (
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="agent-continue"
            onClick={onContinue}
            className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 font-medium text-black transition-colors duration-over hover:bg-gray-200 max-sm:h-11"
          >
            Continue
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Run all (W1-B2): with two or more frame estimate cards in the turn that can run now, one click starts every one of
 * them through its own key (run-all.ts), at most four at a time. The cards stay as they are and keep their own Run.
 * Over what is left of today's cap it starts none and says why; Stop starts no more; once the set settles it says the
 * result in one line. A run is named by the turn's first card key, the same live and from history.
 */
function RunAllControl({ parts, completed, children }: { parts: readonly TurnPart[]; completed: GenerationResults[] | null; children: ReactNode }) {
  const keys = parts.flatMap((p) => (p.kind === "estimate" && p.frameRequest?.canvas?.frameId && p.estimate.approvalKey ? [p.estimate.approvalKey] : []));
  const summary = completed ? <GenerationSummary results={completed}>{children}</GenerationSummary> : children;
  if (keys.length < 2) return summary;
  return <RunAllRow keys={keys} completed={completed} summary={summary}>{children}</RunAllRow>;
}

function RunAllRow({ keys, completed, summary, children }: { keys: string[]; completed: GenerationResults[] | null; summary: ReactNode; children: ReactNode }) {
  const id = `run:${keys[0]}`;
  const { cards, state } = useRunAll(id, keys);
  const running = state.phase === "running";
  const offer = !running && cards.length >= 2;
  // A frame batch has its own placement summary. Individual Run clicks use the same results row as Library.
  if (!offer && state.phase === "idle") return summary;
  if (!offer && !running && completed?.some((r) => r.fixes.length || r.retries.length)) return summary;
  const credits = cards.reduce((n, c) => n + c.estimate.credits, 0);
  const pictures = `${cards.length} ${cards.length === 1 ? "picture" : "pictures"}`;
  return (
    <div data-testid="agent-run-all" data-phase={state.phase} className="flex flex-col gap-1.5 rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs">
      {state.phase === "running" ? (
        <div className="flex items-center gap-2">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden />
          <p role="status" className="min-w-0 flex-1 truncate text-gray-200">
            {state.stopping ? "Stopping: open pictures finish" : `Generating ${state.total} pictures${state.waiting ? ` · ${state.waiting} waiting` : ""}`}
          </p>
          {!state.stopping && state.waiting ? (
            <button
              type="button"
              data-testid="agent-run-all-stop"
              onClick={() => stopRunAll(id)}
              className="inline-flex h-8 shrink-0 items-center rounded-full bg-gray-800 px-3 text-white hover:bg-gray-700 max-sm:h-11"
            >
              Stop
            </button>
          ) : null}
        </div>
      ) : state.phase === "refused" ? (
        <p role="status" data-testid="agent-run-all-refused" className="text-amber-200">
          {state.message}
        </p>
      ) : state.phase === "done" ? (
        <p role="status" data-testid="agent-run-all-summary" className="text-gray-200">
          {state.summary}
        </p>
      ) : null}
      {offer ? (
        <div className="flex items-center justify-end gap-2">
          <p className="min-w-0 flex-1 truncate text-muted-foreground">{pictures}</p>
          <button
            type="button"
            data-testid="agent-run-all-button"
            onClick={() => void runAll(id, cards)}
            className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 font-medium text-black transition-colors duration-over hover:bg-gray-200 max-sm:h-11"
          >
            Run all · {credits} {credits === 1 ? "credit" : "credits"}
          </button>
        </div>
      ) : null}
      {children}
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
export function Part({ part, canvasId, reference, live, hideCards = false, conversationId, onSettled }: { part: TurnPart; canvasId?: string; reference?: ConversationRef; live: boolean; hideCards?: boolean; conversationId?: string; onSettled?: EstimateProps["onSettled"] }) {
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
          {canvasId && part.motionRender && <MotionFullscreen source={{ canvasId, render: part.motionRender }} />}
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
      return <EstimateCard reference={reference} key={part.estimate.approvalKey} conversationId={conversationId} estimate={part.estimate} request={part.frameRequest ?? part.request} live={live} onSettled={onSettled} />;
    case "generation":
      return <GenerationCard job={part.job} reference={reference} />;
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
 * W1-B1 (B-05, narrowed): one card has at most one runnable key in its life, or none. A card from history (or another
 * tab) asks the server what its key did and shows one of: the job it started (no Run), Run for an unused key, or
 * expired (nothing to press) for any other key or a card with no key. A fix or retry gets a separate estimate. A re-price
 * in this tab names the key it replaces. A frame card's request is `frameRequest` (B-06).
 * W1-B2 fix batch 1: what a key did lives in the page's one key record (key-state.ts), shared with Run all: the card
 * reads it and starts through the same `startKey`. A start whose answer was lost and whose key could not be read says
 * "Not confirmed" and the page keeps asking; a job another tab started from a re-price of this card shows here.
 */
const EXPIRED_MESSAGE = "This estimate expired. Ask for a new one in the chat.";
// Fix batch 1 (BLOCK 1): a start or a poll that lost its answer is not a failure; the page keeps asking by key.
const NOT_CONFIRMED_MESSAGE = "Not confirmed. It may have started. Checking…";
const LOST_POLL_MESSAGE = "Not confirmed. It may still be generating. Checking…";
interface EstimateProps {
  reference?: ConversationRef;
  estimate: GenEstimate;
  request?: GenEstimateRequest;
  live?: boolean;
  conversationId?: string;
  onSettled?: (estimate: GenEstimate, result: GenerationResults) => void;
}

function EstimateCard({ estimate, request, reference, live, conversationId, onSettled }: EstimateProps) {
  const { generation, openActorKey, authorityKey } = useAgentCapabilities();
  const storage = historyKey(openActorKey ?? authorityKey, conversationId, estimate.approvalKey);
  const [restored] = useState(() => readHistory(storage));
  const [history, setHistory] = useState(restored);
  useLayoutEffect(() => {
    if (history !== restored) writeHistory(storage, history);
  }, [storage, history, restored]);
  const [jobs, setJobs] = useState(() => new Map<GenEstimate, GenJob>());
  const settle = useCallback((card: GenEstimate, job: GenJob) => {
    setJobs((prev) => prev.get(card) === job ? prev : new Map(prev).set(card, job));
  }, []);
  useEffect(() => {
    const original = jobs.get(estimate);
    if (!original || !onSettled) return;
    const result: GenerationResults = { original, fixes: [], retries: [] };
    for (const card of history.cards) {
      const job = jobs.get(card.estimate);
      if (job?.status === "success") (card.action === "fix" ? result.fixes : result.retries).push(job);
    }
    onSettled(estimate, result);
  }, [estimate, jobs, history.cards, onSettled]);

  if (!generation) return (
    <div data-testid="agent-estimate-card" className="relative rounded-xl border border-gray-800 bg-gray-900 py-2.5 pr-3 pl-16 text-xs">
      <NumberBadge reference={reference} />
      Estimate · {estimate.credits} credits · Image generation is unavailable in this mode.
    </div>
  );
  const controls = {
    settle,
    // A price can arrive after another card was marked or dismissed. Keep those changes.
    append: (card: FollowUp) => setHistory((prev) => ({ ...prev, cards: [...prev.cards, card] })),
    pending: (jobId: string) => history.cards.some((c) => c.parentJobId === jobId && !jobs.has(c.estimate)),
    marked: (jobId: string) => history.good.includes(jobId),
    mark: (jobId: string) => setHistory((prev) => ({
      ...prev, good: prev.good.includes(jobId) ? prev.good.filter((id) => id !== jobId) : [...prev.good, jobId],
    })),
  };
  return (
    <>
      <ActiveEstimateCard reference={reference} estimate={estimate} request={request} live={live} {...controls} />
      {history.cards.map((card) => (
        <ActiveEstimateCard key={card.estimate.approvalKey} {...card} {...controls}
          live={!restored.cards.some((c) => c.estimate.approvalKey === card.estimate.approvalKey)}
          dismiss={() => setHistory((prev) => ({ ...prev, cards: prev.cards.filter((c) => c !== card) }))} />
      ))}
    </>
  );
}

function ActiveEstimateCard({ estimate, request, reference, live = false, settle, append, pending, marked, mark, previousResult, dismiss }: Pick<EstimateProps, "reference" | "estimate" | "request" | "live"> & {
  settle: (estimate: GenEstimate, job: GenJob) => void;
  append: (card: FollowUp) => void;
  pending: (jobId: string) => boolean;
  marked: (jobId: string) => boolean;
  mark: (jobId: string) => void;
  previousResult?: string;
  dismiss?: () => void;
}) {
  const collection = useContext(Collection);
  const followUp = !!dismiss;
  const gen = useGeneration();
  const options = useGenOptions();
  const { flow } = gen;
  // Read once, at mount: `live` turns false on this card when the turn goes on, and that is not a reload. A card that
  // did not stream in this session asks the server what its key did (B-05).
  const [fromHistory] = useState(!live);
  // A card with no key (an old estimate): it runs its own estimate once, then prices again first.
  const [fresh, setFresh] = useState(live);
  const cardKey = estimate.approvalKey;
  const shown = (flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale" || flow.phase === "held") && flow.estimate ? flow.estimate : estimate;
  // The key on screen (a re-price's new key, else the card's own) and its state in the page's one record (key-state.ts),
  // shared with Run all and every other card: this card keeps no copy of it.
  const key = shown.approvalKey ?? undefined;
  const card = useRef<HTMLDivElement>(null);
  const rec = useKeyState(request ? key : undefined, fromHistory && key === cardKey ? "read" : "unused", card, shown.issuedAt);
  const stale = flow.phase === "stale";
  const idle = flow.phase === "idle" || flow.phase === "confirm" || flow.phase === "error" || stale;
  const flowJob = flow.phase === "running" || flow.phase === "done" ? flow.job : null;
  const recJob = rec?.state === "job" || rec?.state === "unconfirmed" ? rec.job : undefined;
  const job = flowJob ?? recJob ?? null;
  // Once a job exists the card shows what the job was made with, not the first estimate (W1-B2 item 8).
  const e = job ? withJob(shown, job) : shown;
  const req = flow.phase === "confirm" || flow.phase === "stale" || flow.phase === "starting" ? flow.req : request;
  const mode = request?.mode ?? "generate";
  const expired = (fromHistory && !!request && !cardKey) || rec?.state === "expired";
  const note = rec?.state === "unused" ? rec.note : undefined;
  const status =
    rec?.state === "starting"
      ? rec.sent
        ? "Starting"
        : "Waiting to start"
      : rec?.state === "unconfirmed"
        ? rec.job
          ? LOST_POLL_MESSAGE
          : NOT_CONFIRMED_MESSAGE
        : rec?.state === "job"
          ? jobStatus(rec.job)
          : expired
            ? EXPIRED_MESSAGE
            : rec?.state === "checking" && flow.phase === "idle"
              ? "Checking this estimate"
              : flow.phase === "estimating"
                ? "Checking the price again"
                : note && (flow.phase === "idle" || flow.phase === "confirm")
                  ? note
                  : flow.phase === "confirm"
                    ? flow.note
                    : stale
                      ? (flow.error ?? "Checking the price for this choice")
                      : flow.phase === "starting"
                        ? "Starting"
                        : flow.phase === "error" || flow.phase === "held"
                          ? flow.message
                          : flowJob
                            ? jobStatus(flowJob)
                            : null;
  // Run on the estimate on screen only when it is known good: a confirmed re-price, or an unused key whose last start
  // did not fail. After a refusal the card prices again first.
  const runs = rec ? !note && (flow.phase === "confirm" || (flow.phase === "idle" && rec.state === "unused")) : flow.phase === "confirm" || (flow.phase === "idle" && fresh);
  const onRun = () => {
    if (!request) return;
    if (!runs) return void gen.ask(req ?? request, null, cardKey);
    const runReq = flow.phase === "confirm" ? flow.req : request;
    const runEst = flow.phase === "confirm" ? flow.estimate : estimate;
    if (!runEst.approvalKey) {
      if (flow.phase === "confirm") return void gen.run();
      setFresh(false);
      return void gen.start(request, estimate);
    }
    // An estimate from before G1 has no approved tuple to send: price it again; the owner runs the new one.
    if (!runBody(runReq, runEst)) return void gen.ask(runReq, "Check the price again before you run it.", cardKey);
    // The same start as Run all: the record says what happened. A changed price on an unused key asks again.
    void startKey({ key: runEst.approvalKey, req: runReq, estimate: runEst }).then((s) => {
      // The card's own key is named: a refusal then records what it learns under it too (the flow names its newest key).
      if (s.state === "unused" && s.changed) void gen.reprice(runReq, cardKey);
    });
  };
  // Run or Check price only when the key allows it: never on a key that is starting, has a job, is not confirmed or expired.
  const offers = idle && !expired && (!rec || rec.state === "unused");
  // Paid Run is off in this build: the price can still be checked, Run cannot be pressed.
  const paidOff = options?.paidRun === false;
  // What Run all may start for this card: exactly what its own Run would, and only a frame card that can run now.
  const runReq = req ?? request;
  const canRun = !!request && !!rec && offers && runs && !stale && shown.allowed && !paidOff && !!runReq?.canvas?.frameId && !!key;
  useEffect(() => {
    if (cardKey) publishCard(cardKey, canRun && runReq && key ? { key, req: runReq, estimate: shown } : null);
  }, [cardKey, canRun, runReq, shown, key]);
  useEffect(() => () => void (cardKey && publishCard(cardKey, null)), [cardKey]);
  const finished = job && (job.status === "success" || job.status === "failure") && job.outcome !== "unknown" && rec?.state !== "unconfirmed" ? job : null;
  useEffect(() => {
    if (finished) settle(estimate, finished);
  }, [finished, estimate, settle]);

  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!collection?.key || !job || (job.status !== "success" && job.status !== "failure") || reported.current === job.id) return;
    reported.current = job.id;
    const known = reference ?? collection.references?.job(job);
    if (!known || known.status === "pending") collection.refresh();
  }, [collection, job, reference]);

  // Save the actual height including any model sliders before they give way to progress and the result.
  const running = rec?.state === "starting" || flow.phase === "starting" || job?.status === "initiated" || job?.status === "in_progress";
  const preserveHeight = !!request && !expired && (!fromHistory || running);
  const height = useRef(0);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    if (offers) {
      el.style.minHeight = "";
      height.current = el.offsetHeight;
    } else el.style.minHeight = (preserveHeight || finished) && height.current ? `${height.current}px` : "";
  }, [offers, options, shown, req, preserveHeight, finished]);
  useEffect(() => {
    if (followUp && !fromHistory) {
      card.current?.focus({ preventScroll: true });
      card.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [followUp, fromHistory]);
  const target = [e.aspect || (e.width && e.height ? `${e.width} × ${e.height}` : null),
    e.frame?.name || e.frame?.id || req?.canvas?.frameId || (req?.canvas ? "Canvas" : "Library")].filter(Boolean).join(" · ");
  const runLabel = runs ? `Run · ${e.credits} ${e.credits === 1 ? "credit" : "credits"}` : "Check price";
  return (
    <div ref={card} data-testid="agent-estimate-card" tabIndex={followUp ? -1 : undefined}
      className={cn("relative flex min-w-0 flex-col rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs focus-visible:outline-2 focus-visible:outline-white/60",
        preserveHeight && "min-h-[222px] max-sm:min-h-[256px]")}>
      <NumberBadge reference={reference ?? (job ? collection?.references?.job(job) : undefined)} />
      {followUp && <p className="mb-1 pl-14 line-clamp-2 break-words text-white" title={request?.prompt}>{request?.prompt}</p>}
      <p data-stale={stale || undefined} className={cn("text-gray-200", !followUp && "min-h-6 pl-14 max-sm:min-h-8", stale && "opacity-50")}>
        Estimate · {e.credits} {e.credits === 1 ? "credit" : "credits"} · {e.spentToday} of {e.dailyCap} spent today, {Math.max(0, e.dailyCap - e.spentToday)} left
      </p>
      <p data-testid="agent-estimate-choice" className="mt-0.5 text-muted-foreground">
        {e.provider} · {choiceLine(e, options)}
        {e.aspect && e.width && e.height ? ` · ${e.aspect} · ${e.provider === "mock" ? "" : "about "}${e.width} × ${e.height} px` : ""}
        {e.livePrice === false ? " · fixed price" : ""}
        {e.allowed ? "" : ` · not allowed: ${e.reason ?? "over the cap"}`}
      </p>
      {e.frame ? (
        <p data-testid="agent-estimate-frame" className="mt-0.5 text-muted-foreground">
          Lands in {e.frame.name ?? "the frame"} ({e.frame.width} × {e.frame.height}){e.frame.crop ? `, cropped: the picture is ${e.aspect} and the frame is not` : ""}
          {e.frame.smaller ? ", smaller than the frame" : ""}.
        </p>
      ) : null}
      {job?.sizeNote && job.landing?.placed && e.frame && (
        <p className="mt-1 text-gray-300">Frame kept at {e.frame.width} × {e.frame.height}. The original is in the library.</p>
      )}
      {request && options && req && offers ? (
        <GenOptionsControls
          options={options}
          mode={mode}
          value={resolveChoice(options, mode, choiceOf(req, stale || flow.phase === "error" ? null : e))}
          onChange={(c) => gen.change({ ...req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined }, e, cardKey)}
          className="mt-2"
        />
      ) : null}
      {e.sendsMedia.length ? (
        <ul className="mt-2 flex flex-col gap-1">
          {e.sendsMedia.map((m) => (
            <li key={`${m.itemId}:${m.part ?? ""}`} className="flex items-center justify-between gap-2">
              <span className={cn("min-w-0 text-gray-300", m.itemId === previousResult ? "break-words" : "truncate")} title={m.title}>
                {m.itemId === previousResult ? "Sends: the previous result" : `Sends ${m.title.trim() || "an untitled item"}`}
              </span>
              <RightsChip use={m.rightsUse} commercialUse={m.commercialUse} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-gray-300">Prompt only: no reference image is sent</p>
      )}
      {request && paidOff && offers ? (
        <p data-testid="paid-run-off" role="status" className="mt-2 text-muted-foreground">
          {PAID_RUN_OFF_MESSAGE}
        </p>
      ) : null}
      {finished && runReq ? (
        <GenerationResultActions
          key={finished.id}
          job={finished}
          request={runReq}
          approvalKey={key}
          status={jobStatus(finished)}
          marked={marked(finished.id)}
          onMark={() => mark(finished.id)}
          pendingQuote={pending(finished.id)}
          onEstimate={(next, req) => append({
            estimate: next, request: req, parentJobId: finished.id,
            action: finished.status === "success" ? "fix" : "retry",
            previousResult: finished.status === "success" ? finished.itemId : previousResult,
          })}
        />
      ) : request ? (
        <div className="flex flex-1 items-end justify-end gap-2 pt-2">
          {status ? (
            <p data-testid="agent-estimate-status" role="status" className={cn("min-w-0 flex-1 text-muted-foreground", flow.phase === "held" || rec?.state === "unconfirmed" || job?.outcome === "unknown" ? "text-amber-200" : note || flow.phase === "error" ? "whitespace-normal break-words" : job?.landing?.placed === false ? "" : "truncate")}>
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
          ) : null}
          {dismiss && (expired || offers) && (
            <button type="button" onClick={dismiss} className="h-8 rounded-full px-3 text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-white/60 max-sm:h-11">
              Dismiss
            </button>
          )}
          {offers && runs && !status && <span className="min-w-0 flex-1 break-words text-gray-300">Unused · {target}</span>}
          {offers ? (
            <button
              type="button"
              data-testid="agent-estimate-run"
              aria-label={runLabel + " · " + target}
              disabled={stale || (runs && (!e.allowed || paidOff))}
              onClick={onRun}
              className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 font-medium text-black transition-colors duration-over hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-white/60 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground max-sm:h-11"
            >
              {runLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The card's line for a job it shows. */
function jobStatus(job: GenJob): string {
  if (job.outcome === "unknown") return "Generation outcome unknown. It may have started.";
  if (job.status === "success") {
    const placement = job.frameId ? "Placed in the frame" : "Placed on the canvas";
    if (job.landing)
      return job.landing.placed
        ? isMockJob(job)
          ? `${placement} (mock provider: a placeholder, not a real image)${sizeWords(job)}`
          : `${placement}${sizeWords(job)}`
        : `${notPlaced(job.landing.reason)}. It is in the library.`;
    return isMockJob(job) ? `Placeholder made (mock provider, not a real image)${sizeWords(job)}` : `Saved to the library${sizeWords(job)}`;
  }
  if (job.status === "failure") return job.errorCode ? GEN_ERROR_WORDS[job.errorCode] : "Failed";
  return "Generating";
}

/** The estimate as the job ran it: the job's provider, model, level, quality, aspect, size and credits (item 8). */
function withJob(e: GenEstimate, job: GenJob): GenEstimate {
  return {
    ...e,
    provider: job.provider,
    model: job.model,
    credits: job.credits,
    resolution: job.resolution === undefined ? e.resolution : job.resolution,
    quality: job.quality === undefined ? e.quality : job.quality,
    aspect: job.aspect ?? e.aspect,
    width: job.width ?? e.width,
    height: job.height ?? e.height,
  };
}

/** A frame job's "made, not placed" line: the server's reason already starts with those words (W-01). */
/** The provider's real size when it is not the size asked (W-04). */
function sizeWords(job: GenJob): string {
  return job.sizeNote ? ` (${job.sizeNote})` : "";
}

function notPlaced(reason: string | null): string {
  const r = reason ?? "the frame changed";
  const text = /^made, not placed/i.test(r) ? r : `made, not placed: ${r}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function GenerationCard({ job, reference }: { job: GenJob; reference?: ConversationRef }) {
  const running = job.status === "initiated" || job.status === "in_progress";
  // The mock provider draws a flat colour, not an image (dock intent decision 2): say so.
  const mock = isMockJob(job);
  return (
    <div data-testid="agent-generation-card" data-status={job.status} data-placeholder={mock} className="relative flex items-center gap-2.5 rounded-xl border border-gray-800 bg-gray-900 py-2.5 pr-3 pl-16 text-xs">
      <NumberBadge reference={reference} />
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
