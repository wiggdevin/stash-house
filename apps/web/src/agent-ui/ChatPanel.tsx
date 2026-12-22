"use client";
import { AGENT_DEFAULT_MODEL, AGENT_MODEL_REGISTRY, AgentModelSchema, appPath, PAID_RUN_OFF_MESSAGE, scopeKey, type AgentModelInfo, type AgentScope, type Conversation, type ConversationRef, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { Cable, Check, ChevronDown, History, Loader2, MessageSquarePlus, Navigation, Pin, PinOff, TriangleAlert, Undo2, Zap } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useMoreBelow } from "@/canvas/useEdgeFade";
import { GeneratedBlock, PanelAnswer } from "@/genui";
import { Markdown } from "@/kinds/shared/ui";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { MotionFullscreen } from "@/maker/motion/Fullscreen";
import { userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";
import { useAgentCapabilities } from "./capabilities";
import { listModels } from "./client";
import { ConversationList } from "./ConversationList";
import { MatrixMark } from "./dock/MatrixMark";
import { choiceLine, frameNote, GenOptionsControls, RightsChip } from "./EstimateConfirm";
import { historyKey, readHistory, writeHistory, type FollowUp } from "./generation-history";
import { GenerationResultActions, GenerationSummary, type GenerationResults } from "./GenerationResultActions";
import { ChargeNotice } from "./GenerationStatus";
import { choiceOf, resolveChoice, useGenOptions } from "./genOptions";
import { startKey, useKeyState, type KeyState } from "./key-state";
import { ResearchResults } from "./ResearchResults";
import { researchOf } from "./research-results";
import { publishCard, runAll, stopRunAll, useRunAll } from "./run-all";
import { runBody } from "./run-body";
import { ICON_BTN, patchChoice, plural, PRIMARY_PILL } from "./shared";
import { clearUnsent, deleteThread, ensureThreads, getSession, markReceiptUndone, openThread, pendingOp, refreshThreads, renameThread, restoreThread, sendBlocked, setModel, useChatSession, type ChatSession } from "./store";
import { CONTINUE_MESSAGE, GEN_ERROR_WORDS, inspirationText, isMockJob, modelLabel, savedSteps, TOOL_LABELS, toolSummaryText, type AssistantTurn, type Turn, type TurnPart, type TurnReceipt } from "./thread";
import { Picture, askWith } from "./dock/Pictures";
import { ToolResultCards } from "./thread/actions";
import { Collection, NumberBadge, StartWithReply } from "./thread/collection";
import { useGeneration, type GenFlow } from "./useGeneration";

const REGISTRY_FALLBACK: AgentModelInfo[] = AGENT_MODEL_REGISTRY.map((m) => ({ id: m.id, label: m.label, provider: m.provider, runner: m.runner, vision: m.vision, default: m.id === AGENT_DEFAULT_MODEL, available: true, reason: null }));
const SEC_PILL = "inline-flex h-8 shrink-0 items-center rounded-full bg-gray-800 px-3 text-white hover:bg-gray-700 max-sm:h-11";
const CARD_BOX = "rounded-xl border border-gray-800 bg-gray-900 px-3 py-2.5 text-xs";
export type ChatController = ReturnType<typeof useChatController>;

export function useChatController(scope: AgentScope, active: boolean) {
  const session = useChatSession(scope), [draft, setDraft] = useState(""), [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<"thread" | "history">("thread"), [models, setModels] = useState<AgentModelInfo[]>(REGISTRY_FALLBACK), first = useRef(true);
  const loadList = useCallback(() => refreshThreads(scope), [scope]);
  useEffect(() => { if (!active) return; void (first.current && session.thread === "idle" ? restoreThread(scope) : first.current ? ensureThreads(scope) : refreshThreads(scope)); first.current = false; /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [scope, active]);
  useEffect(() => { if (!active) return; const c = new AbortController(); listModels(c.signal).then((m) => !c.signal.aborted && m.length && setModels(m)).catch(() => undefined); return () => c.abort(); }, [active]);
  const openConversation = useCallback(async (c: Conversation) => { const r = await openThread(scope, c.id); if (r === "stale") return r; setView("thread"); const s = getSession(scope); setNotice(r === "failed" && s.thread !== "failed" ? s.threadsNote : null); return r; }, [scope]);
  const renameConversation = useCallback((id: string, title: string) => renameThread(scope, id, title), [scope]);
  const deleteConversation = useCallback(async (id: string) => { const isCur = getSession(scope).conversationId === id, ok = await deleteThread(scope, id); if (ok && isCur) setView("thread"); return ok; }, [scope]);
  const retry = useCallback(async () => { const id = getSession(scope).conversationId; await (id ? openThread(scope, id) : restoreThread(scope)); }, [scope]);
  const threadTitle = session.thread === "failed" ? "Chat not loaded" : session.conversationId ? session.frames.find((r) => r.conversationId === session.conversationId)?.frame.name || session.threads?.find((c) => c.id === session.conversationId)?.title || "This chat" : session.thread === "loading" ? "Loading chat…" : "New chat";
  const lastSent = [...session.turns].reverse().flatMap((t) => (t.role === "user" && userMessageLine(t.text) === t.text ? [t.text] : []))[0] ?? null;
  return { session, draft, setDraft, notice, setNotice, view, setView, convs: session.threads, historyNote: session.threadsNote, models, loadList, openConversation, renameConversation, deleteConversation, retry, threadTitle, lastSent };
}

export function ThreadHeader({ scope, title, ctl, onNew, pin, onCollapse, follow, autonomy }: { scope: AgentScope; title: string; ctl: ChatController; onNew: () => void; pin?: { pinned: boolean; toggle: () => void }; onCollapse?: () => void; follow?: { on: boolean; toggle: () => void }; autonomy?: { on: boolean; toggle: () => void } }) {
  const ids = useId(), hist = ctl.view === "history", toggle = () => { ctl.setView(hist ? "thread" : "history"); void ctl.loadList(); };
  return (
    <header className="agent-thread-header flex h-11 shrink-0 items-center gap-1 border-b border-gray-800 pr-1.5 pl-3 max-sm:h-14">
      <h2 className="min-w-0 flex-1 text-xs font-medium text-gray-300" id={`${ids}-title`} data-testid="agent-scope">
        <button type="button" data-testid="agent-thread-title" aria-expanded={hist} aria-label={`${ctl.threadTitle}, ${title}: ${hist ? "back to chat" : "switch chat"}`} title={hist ? "Back to chat" : "Switch chat"} onClick={toggle} className="-ml-1.5 flex max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 py-1 text-left hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:min-h-11">
          <span className="min-w-0 truncate">{ctl.threadTitle}</span><ChevronDown className={cn("size-3.5 shrink-0 text-gray-500 transition-transform duration-over", hist && "rotate-180")} aria-hidden />
        </button>
      </h2>
      {follow && (
        <button type="button" data-testid="agent-follow" aria-label={follow.on ? "Following agent navigation" : "Follow agent navigation"} title={follow.on ? "Follow agent: on" : "Follow agent: off"} aria-pressed={follow.on} onClick={follow.toggle} className={cn(ICON_BTN, follow.on && "bg-gray-800/70 text-white")}>
          <Navigation className="size-4" aria-hidden />
        </button>
      )}
      {autonomy && (
        <button type="button" data-testid="agent-autonomy" aria-label={autonomy.on ? "Autonomous mode on" : "Autonomous mode off"} title={autonomy.on ? "Autonomous mode: on" : "Autonomous mode: off"} aria-pressed={autonomy.on} onClick={autonomy.toggle} className={cn(ICON_BTN, autonomy.on && "bg-gray-800/70 text-white")}>
          <Zap className="size-4" aria-hidden />
        </button>
      )}
      <button type="button" data-testid="agent-history" aria-label={hist ? "Back to chat" : "Chat history"} title={hist ? "Back to chat" : "Chat history"} aria-pressed={hist} onClick={toggle} className={cn(ICON_BTN, hist && "bg-gray-800 text-white")}><History className="size-4" aria-hidden /></button>
      <button type="button" data-testid="agent-new-chat" aria-label="New chat" title="New chat" onClick={onNew} className={ICON_BTN}><MessageSquarePlus className="size-4" aria-hidden /></button>
      {process.env.NEXT_PUBLIC_STASH_ENABLE_BYOA === "1" && <ScopedAnchor data-testid="agent-connect-own" href={scope.type === "canvas" ? `/connect-agents?canvas=${encodeURIComponent(scope.canvasId)}` : "/connect-agents"} aria-label="Connect your own agent" title="Connect your own agent" className={ICON_BTN}><Cable className="size-4" aria-hidden /></ScopedAnchor>}
      {pin && <button type="button" data-testid="agent-pin" aria-label={pin.pinned ? "Unpin from the side" : "Pin to the side"} title={pin.pinned ? "Unpin" : "Pin to the side"} aria-pressed={pin.pinned} onClick={pin.toggle} className={ICON_BTN}>{pin.pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}</button>}
      {onCollapse && <button type="button" data-testid="agent-dock-close" aria-label="Collapse chat" title="Collapse (Esc)" onClick={onCollapse} className={ICON_BTN}><ChevronDown className="size-4" aria-hidden /></button>}
    </header>
  );
}

export function ThreadBody({ scope, ctl, suggestions, onSend, reduced }: { scope: AgentScope; ctl: ChatController; suggestions: readonly string[]; onSend: (text: string, continuing?: boolean) => void; reduced: boolean }) {
  const { session, view } = ctl, working = session.busy && (!session.frames.some((r) => r.live) || session.frames.some((r) => r.live && r.conversationId && r.conversationId === session.conversationId));
  const { ref: scroller, el: scrollEl, more } = useMoreBelow<HTMLDivElement>(), [above, setAbove] = useState(false);
  useEffect(() => { if (!scrollEl) return; const u = () => setAbove(scrollEl.scrollTop > 1); u(); scrollEl.addEventListener("scroll", u, { passive: true }); return () => scrollEl.removeEventListener("scroll", u); }, [scrollEl]);
  const last = session.turns.at(-1), lastSig = last ? `${last.id}:${last.role === "assistant" ? `${last.status}:${last.parts.length}:${last.parts.at(-1)?.kind === "text" ? (last.parts.at(-1) as { text: string }).text.length : 0}` : ""}` : "";
  useEffect(() => { if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight; }, [lastSig, view, scrollEl, session.busy]);
  const busy = session.busy || !!pendingOp(session);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4" data-testid="agent-messages" data-scope={scopeKey(scope)}>
        {view === "history" ? <ConversationList convs={ctl.convs} note={ctl.historyNote} activeId={session.conversationId} busy={busy} onOpen={(c) => void ctl.openConversation(c)} onRename={(id, t) => void ctl.renameConversation(id, t)} onDelete={ctl.deleteConversation} />
          : session.turns.length ? (
            <PanelAnswer.Provider value={session.busy ? null : onSend}>
              <ol className="flex flex-col gap-5 py-4" aria-busy={working || undefined} data-testid="agent-thread" role="log">
                {session.turns.map((t) => <li key={t.id}><TurnView turn={t} canvasId={scope.type === "canvas" ? scope.canvasId : undefined} onClearUnsent={session.unsent.some((d) => d.user.id === t.id) ? () => clearUnsent(scope, t.id) : undefined} onContinue={continueOffered(session, t) ? () => onSend(CONTINUE_MESSAGE, true) : undefined} onUndoReceipt={(receiptId, summary) => markReceiptUndone(scope, receiptId, summary)} /></li>)}
                <li aria-hidden={!working || undefined} className="h-5">{working ? <ActivityRow activity={activityOf(session.turns)} reduced={reduced} /> : null}</li>
              </ol>
            </PanelAnswer.Provider>
          ) : (
            <div className="flex min-h-full flex-col justify-end gap-6 py-6" data-testid="agent-empty">
              <div><p className="text-sm font-medium text-white">Ask the agent</p><p className="mt-1 text-sm text-muted-foreground">It sees your selection and your library, and can place, arrange and remix.</p></div>
              {suggestions.length > 0 && <ul className="flex flex-wrap items-start gap-2">{suggestions.map((s) => <li key={s}><button type="button" data-testid="agent-suggestion" onClick={() => onSend(s)} className="inline-flex min-h-8 items-center rounded-full border border-border px-3 py-1 text-left text-sm text-gray-300 transition-colors duration-over hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:min-h-11">{s}</button></li>)}</ul>}
              {ctl.convs?.length ? <div><p className="mb-1 text-xs text-muted-foreground">Recent</p><ConversationList convs={ctl.convs.slice(0, 5)} note={null} activeId={null} busy={busy} onOpen={(c) => void ctl.openConversation(c)} compact /></div> : null}
            </div>
          )}
      </div>
      {above && <div aria-hidden data-testid="agent-messages-fade-top" className="pointer-events-none absolute inset-x-0 top-0 h-3 bg-gradient-to-b from-[rgb(21_21_21)] to-transparent" />}
      {more && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-3 bg-gradient-to-t from-[rgb(21_21_21)] to-transparent" />}
    </div>
  );
}

export function ModelPicker({ scope, ctl }: { scope: AgentScope; ctl: ChatController }) {
  const { session, models } = ctl, chosen = models.find((m) => m.id === session.model);
  return (
    <label className="relative inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-gray-300 hover:text-white max-sm:h-11">
      <span className="sr-only">Model</span>
      <select data-testid="agent-model" aria-label="Model" value={session.model} disabled={session.busy} title={chosen?.available === false ? (chosen.reason ?? "Not available") : "Model for the next message"} onChange={(e) => { const m = AgentModelSchema.safeParse(e.target.value); if (m.success) setModel(scope, m.data); }} className="max-w-36 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-4 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] disabled:cursor-not-allowed max-sm:min-h-11">
        {models.map((m) => <option key={m.id} value={m.id} disabled={!m.available} title={m.reason ?? undefined}>{m.available ? m.label : `${m.label} (${m.reason ?? "not available"})`}</option>)}
      </select>
      <ChevronDown data-testid="agent-model-chevron" className="pointer-events-none absolute right-2 size-3.5 text-gray-400" aria-hidden />
    </label>
  );
}

export interface Activity { verb: string; pattern: "think" | "read" | "place"; toolLine: string | null; steps: { done: number; total: number } | null; placed: number; placedIds: string[]; }
const PLACED_NODE = /^placed node ([A-Za-z0-9_:-]{1,100})$/, ING: Record<string, string> = { Set: "Setting", Lay: "Laying", Get: "Getting" };
const ing = (w: string) => ING[w] ?? (w.endsWith("e") && !w.endsWith("ee") ? `${w.slice(0, -1)}ing` : `${w}ing`);
const READS = /^(search_|get_|list_|view_|read)/, PLACES = /^(place_|move_|resize_|explode_|create_|remove_|add_|layout_|set_|apply_|compose_)/;

export function activityOf(turns: readonly Turn[]): Activity {
  const turn = [...turns].reverse().find((t): t is AssistantTurn => t.role === "assistant"), tools = (turn?.parts ?? []).filter((p): p is Extract<TurnPart, { kind: "tool" }> => p.kind === "tool");
  const running = [...tools].reverse().find((p) => p.status === "running"), finished = tools.filter((p) => p.status !== "running"), lastDone = finished.at(-1), placedTools = tools.filter((p) => p.name === "place_item" && p.status === "ok");
  const placedIds = placedTools.flatMap((p) => { const ids = p.items?.flatMap((i) => i.nodeIds ?? []) ?? []; return ids.length ? ids : (PLACED_NODE.exec(p.summary)?.[1] ?? []); });
  let verb = "Thinking", pattern: Activity["pattern"] = "think";
  if (running) { const [first, ...rest] = TOOL_LABELS[running.name].split(" "); verb = [ing(first!), ...rest.map((w) => w.toLowerCase())].join(" "); pattern = READS.test(running.name) ? "read" : PLACES.test(running.name) ? "place" : "think"; }
  return { verb, pattern, toolLine: lastDone ? [TOOL_LABELS[lastDone.name], toolSummaryText(lastDone)].filter(Boolean).join(" · ") : null, steps: tools.length ? { done: finished.length, total: tools.length } : null, placed: placedTools.length, placedIds };
}
function ActivityRow({ activity, reduced }: { activity: Activity; reduced: boolean }) {
  const [shown, setShown] = useState(activity.verb), last = useRef(0);
  useEffect(() => { if (activity.verb === shown) return; const t = setTimeout(() => { last.current = Date.now(); setShown(activity.verb); }, Math.max(0, last.current + 400 - Date.now())); return () => clearTimeout(t); }, [activity.verb, shown]);
  return <p data-testid="agent-activity" className="flex h-5 items-center gap-2 text-sm"><MatrixMark pattern={activity.pattern} reduced={reduced} size={16} /><Verb text={shown} reduced={reduced} /></p>;
}
export function Verb({ text, reduced }: { text: string; reduced: boolean }) {
  return (
    <span className="relative inline-grid min-w-0">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span key={text} data-testid="agent-verb" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4, filter: "blur(2px)" }} animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, filter: "blur(0px)", backgroundPosition: ["100% 0%", "-100% 0%"] }} exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4, filter: "blur(2px)" }} transition={reduced ? { duration: 0.12, ease: "linear" } : { duration: 0.16, ease: [0.23, 1, 0.32, 1], backgroundPosition: { duration: 1.6, ease: "linear", repeat: Infinity } }} className={cn("truncate", reduced ? "text-gray-300" : "bg-clip-text text-transparent")} style={reduced ? undefined : { backgroundImage: "linear-gradient(90deg, #9b9b9b 0%, #9b9b9b 35%, #fdfdfd 50%, #9b9b9b 65%, #9b9b9b 100%)", backgroundSize: "200% 100%" }}>{text}</motion.span>
      </AnimatePresence>
    </span>
  );
}

export const continueOffered = (s: Pick<ChatSession, "turns" | "busy" | "stale" | "op" | "thread">, turn: Turn): boolean =>
  turn === s.turns.at(-1) && turn.role === "assistant" && !!turn.cutOff && turn.status === "error" && !s.busy && !s.stale && !sendBlocked(s as ChatSession);
export function TurnView({ turn, canvasId, onClearUnsent, onContinue, onUndoReceipt }: { turn: Turn; canvasId?: string; onClearUnsent?: () => void; onContinue?: () => void; onUndoReceipt?: (receiptId: string, summary?: string) => void }) {
  if (turn.role !== "user") return <AssistantView canvasId={canvasId} key={turn.conversationId} turn={turn} onContinue={onContinue} onUndoReceipt={onUndoReceipt} />;
  return <div className="flex flex-col items-end pl-12" data-testid="agent-turn-user">
    {turn.files?.length && <><div className="flex flex-wrap justify-end gap-1">{turn.files.map((file,i) => <Picture key={i} file={file} className="size-20 rounded-xl object-cover" />)}</div>
    <button type="button" className="min-h-11 px-2 text-xs text-gray-300" onClick={() => askWith({ text: turn.text, files: turn.files!, canvasId })}>Use again</button></>}
    {turn.text && <p className="max-w-full rounded-2xl bg-gray-800 px-3.5 py-2 text-sm break-words whitespace-pre-wrap text-white">{userMessageLine(turn.text)}</p>}{onClearUnsent && <button type="button" onClick={onClearUnsent} className="h-7 rounded-full px-2 text-xs text-gray-400 hover:text-white max-sm:h-11">Clear unsent message</button>}</div>;
}
export function repeatedPlacements(parts: readonly TurnPart[]): Set<number> {
  const shown = new Set<string>(), out = new Set<number>();
  parts.forEach((p, i) => { if (p.kind !== "tool" || p.status !== "ok" || !p.items?.length) return; if (p.name === "place_item" && p.items.every((it) => shown.has(it.itemId))) out.add(i); for (const it of p.items) shown.add(it.itemId); });
  return out;
}

function AssistantView({ turn, canvasId, onContinue, onUndoReceipt }: { turn: AssistantTurn; canvasId?: string; onContinue?: () => void; onUndoReceipt?: (receiptId: string, summary?: string) => void }) {
  const collection = useContext(Collection), repeats = repeatedPlacements(turn.parts), empty = !turn.parts.some((p) => (p.kind === "text" && p.text) || p.kind === "panel");
  const [results, setResults] = useState(() => new Map<GenEstimate, GenerationResults>()), settled = useCallback((estimate: GenEstimate, result: GenerationResults) => setResults((prev) => new Map(prev).set(estimate, result)), []);
  const cards = turn.parts.flatMap((p) => (p.kind === "estimate" && (p.request || p.frameRequest) ? [p.estimate] : [])), jobs = cards.flatMap((e) => results.get(e) ?? []);
  const completed = turn.status !== "running" && cards.length > 1 && jobs.length === cards.length ? jobs : null, model = modelLabel(turn), using = inspirationText(turn.inspiration);
  const steps = turn.cutOff && turn.status === "error" ? savedSteps(turn) : null, frameKeys = turn.parts.flatMap((p) => (p.kind === "estimate" && p.frameRequest?.canvas?.frameId && p.estimate.approvalKey ? [p.estimate.approvalKey] : []));
  const replyStart = turn.status === "done" && <StartWithReply items={collection?.references?.readyIn(turn) ?? []} />, summary = completed ? <GenerationSummary results={completed}>{replyStart}</GenerationSummary> : replyStart;
  return (
    <div className="flex flex-col gap-2" data-testid="agent-turn-assistant" data-status={turn.status} data-provider={turn.provider ?? undefined}>
      {(model || using) && <p className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="agent-turn-meta">{model && <span data-testid="agent-turn-model" className="shrink-0 text-gray-400">{model}</span>}{model && using && <span aria-hidden>·</span>}{using && <span data-testid="agent-inspiration" className="min-w-0 truncate">{using}</span>}</p>}
      {turn.parts.map((p, i) => p.kind === "panel" && (turn.status === "error" || turn.status === "stopped") ? null : <Part canvasId={canvasId} key={partKey(p, i)} part={p} reference={collection?.references?.card(turn, p)} live={turn.status === "running" && (p.kind === "panel" || i === turn.parts.length - 1)} hideCards={repeats.has(i)} conversationId={turn.conversationId} onSettled={settled} />)}
      {frameKeys.length >= 2 ? <RunAllRow keys={frameKeys} completed={completed} summary={summary}>{replyStart}</RunAllRow> : summary}
      {turn.status !== "running" && turn.receipt && <ReceiptBar receipt={turn.receipt} canvasId={canvasId} onUndone={onUndoReceipt} />}
      {turn.status === "running" && empty && turn.parts.at(-1)?.kind !== "tool" && <span className="sr-only">Thinking…</span>}
      {turn.error && <p data-testid="agent-turn-error" role={turn.status === "error" ? "alert" : undefined} className={cn("text-xs", turn.status === "error" ? "text-destructive" : "text-muted-foreground")}>{turn.error}</p>}
      {steps && <div data-testid="agent-cut-off" className={cn(CARD_BOX, "flex flex-col gap-1.5")}>{steps.length ? <><p className="text-muted-foreground">Saved before it stopped</p><ul className="flex flex-col gap-0.5 text-gray-200">{steps.map((s, i) => <li key={i} className="break-words">{s}</li>)}</ul></> : <p className="text-muted-foreground">Nothing was saved before it stopped.</p>}{onContinue && <div className="flex justify-end"><button type="button" data-testid="agent-continue" onClick={onContinue} className={PRIMARY_PILL}>Continue</button></div>}</div>}
    </div>
  );
}

function ReceiptBar({ receipt, canvasId, onUndone }: { receipt: TurnReceipt; canvasId?: string; onUndone?: (receiptId: string, summary?: string) => void }) {
  const [undoing, setUndoing] = useState(false);
  const [localUndone, setLocalUndone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const undone = !!receipt.undone || localUndone !== null;
  const undoText = receipt.undoSummary ?? localUndone;

  const undo = async () => {
    if (undoing || undone) return;
    setUndoing(true);
    setError(null);
    try {
      const res = await fetch(appPath("/api/agent/undo"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receiptId: receipt.receiptId }),
      });
      const body = (await res.json().catch(() => null)) as { undone?: boolean; summary?: string; error?: string } | null;
      if (!res.ok || body?.undone === false) {
        setError(body?.error || body?.summary || "Could not undo this run.");
        return;
      }
      const nextSummary = body?.summary || "Changes reverted.";
      setLocalUndone(nextSummary);
      onUndone?.(receipt.receiptId, nextSummary);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("stash:undo-completed", { detail: { receiptId: receipt.receiptId } }));
        window.dispatchEvent(new CustomEvent("stash:picks-updated", { detail: { canvasId } }));
        window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
      }
    } catch {
      setError("Could not reach the server to undo this run.");
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div data-testid="agent-receipt" data-receipt-id={receipt.receiptId} className={cn(CARD_BOX, "flex flex-col gap-1.5")}>
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-gray-300">
          {undone ? `Undone · ${undoText || receipt.summary}` : receipt.summary}
        </p>
        {receipt.undoable && !undone && (
          <button
            type="button"
            data-testid="agent-undo-run"
            aria-label="Undo this run"
            disabled={undoing}
            onClick={() => void undo()}
            className={cn(SEC_PILL, "gap-1.5 text-xs disabled:opacity-50")}
          >
            {undoing ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Undo2 className="size-3.5" aria-hidden />}
            <span>{undoing ? "Undoing…" : "Undo this run"}</span>
          </button>
        )}
      </div>
      {error && <p role="alert" data-testid="agent-undo-error" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function RunAllRow({ keys, completed, summary, children }: { keys: string[]; completed: GenerationResults[] | null; summary: ReactNode; children: ReactNode }) {
  const id = `run:${keys[0]}`, { cards, state } = useRunAll(id, keys), running = state.phase === "running", offer = !running && cards.length >= 2;
  if ((!offer && state.phase === "idle") || (!offer && !running && completed?.some((r) => r.fixes.length || r.retries.length))) return summary;
  const credits = cards.reduce((n, c) => n + c.estimate.credits, 0);
  return (
    <div data-testid="agent-run-all" data-phase={state.phase} className={cn(CARD_BOX, "flex flex-col gap-1.5")}>
      {state.phase === "running" ? <div className="flex items-center gap-2"><Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden /><p role="status" className="min-w-0 flex-1 truncate text-gray-200">{state.stopping ? "Stopping: open pictures finish" : `Generating ${state.total} pictures${state.waiting ? ` · ${state.waiting} waiting` : ""}`}</p>{!state.stopping && state.waiting > 0 && <button type="button" data-testid="agent-run-all-stop" onClick={() => stopRunAll(id)} className={SEC_PILL}>Stop</button>}</div>
        : state.phase === "refused" ? <p role="status" data-testid="agent-run-all-refused" className="text-amber-200">{state.message}</p>
        : state.phase === "done" ? <p role="status" data-testid="agent-run-all-summary" className="text-gray-200">{state.summary}</p> : null}
      {offer && <div className="flex items-center justify-end gap-2"><p className="min-w-0 flex-1 truncate text-muted-foreground">{plural(cards.length, "picture")}</p><button type="button" data-testid="agent-run-all-button" onClick={() => void runAll(id, cards)} className={PRIMARY_PILL}>Run all · {plural(credits, "credit")}</button></div>}
      {children}
    </div>
  );
}

export function announcement(turn: Turn | undefined): string {
  if (!turn || turn.role !== "assistant" || turn.status === "running") return "";
  const text = turn.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join(" ").trim(), said = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  return turn.status === "done" ? said : [said, turn.error ?? ""].filter(Boolean).join(" ");
}
const partKey = (p: TurnPart, i: number) => p.kind === "tool" ? `tool:${p.callId}` : p.kind === "estimate" ? `est:${p.callId}:${i}` : p.kind === "generation" ? `gen:${p.job.id}` : p.kind === "panel" ? `panel:${i}` : `text:${i}`;

export function Part({ part, canvasId, reference, live, hideCards = false, conversationId, onSettled }: { part: TurnPart; canvasId?: string; reference?: ConversationRef; live: boolean; hideCards?: boolean; conversationId?: string; onSettled?: EstimateProps["onSettled"] }) {
  switch (part.kind) {
    case "text": return <div data-testid="agent-answer" data-open={part.open || undefined} className="text-sm leading-[22px] text-gray-200 [&_p]:text-gray-200"><Markdown>{part.text}</Markdown></div>;
    case "tool": {
      const webSet = part.name === "search_web_references" && part.status === "ok" ? setIdOfSummary(part.summary) : null, words = toolSummaryText(part);
      const line = (
        <p data-testid="agent-tool-line" data-tool={part.name} data-status={part.status} className="flex min-w-0 items-center gap-2 text-xs text-gray-400">
          <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden>{part.status === "running" ? <Loader2 className={cn("size-3.5", live && "animate-spin motion-reduce:animate-none")} /> : part.status === "ok" ? <Check className="size-3.5" /> : <TriangleAlert className="size-3.5 text-destructive" />}</span>
          <span className="sr-only">{part.status === "running" ? "Running:" : part.status === "ok" ? "Done:" : "Failed:"}</span>
          <span className="shrink-0 text-gray-300">{TOOL_LABELS[part.name]}</span>{words && <span className="min-w-0 truncate" title={words}>{words}</span>}
          {canvasId && part.motionRender && <MotionFullscreen source={{ canvasId, render: part.motionRender }} />}
        </p>
      );
      const research = !hideCards && researchOf(part);
      const cards = !hideCards && part.status === "ok" && part.items?.length ? <ToolResultCards items={part.items} label={`${TOOL_LABELS[part.name]} results`} /> : null;
      if (!webSet && !cards && !research) return line;
      return (
        <div className="flex flex-col gap-2">
          {line}
          {research && <ResearchResults key={JSON.stringify([conversationId, canvasId, part.callId, research.results.map((r) => r.url)])} {...research} canvasId={canvasId} />}
          {webSet && <WebRefGrid setId={webSet} />}
          {cards}
        </div>
      );
    }
    case "estimate": return <EstimateCard reference={reference} key={part.estimate.approvalKey} conversationId={conversationId} estimate={part.estimate} request={part.frameRequest ?? part.request} live={live} onSettled={onSettled} />;
    case "generation": return <GenerationCard job={part.job} reference={reference} />;
    case "panel": return <GeneratedBlock libraryId={part.libraryId} version={part.version} source={part.source} live={live} />;
  }
}

interface EstimateProps { reference?: ConversationRef; estimate: GenEstimate; request?: GenEstimateRequest; live?: boolean; conversationId?: string; onSettled?: (estimate: GenEstimate, result: GenerationResults) => void; }
const estimateStatus = (rec: KeyState | null, flow: GenFlow, expired: boolean, note: string | undefined, flowJob: GenJob | null): string | null =>
  rec?.state === "starting" ? (rec.sent ? "Starting" : "Waiting to start") : rec?.state === "unconfirmed" ? (rec.job ? "Not confirmed. It may still be generating. Checking…" : "Not confirmed. It may have started. Checking…")
  : rec?.state === "job" ? jobStatus(rec.job) : expired ? "This estimate expired. Ask for a new one in the chat." : rec?.state === "checking" && flow.phase === "idle" ? "Checking this estimate"
  : flow.phase === "estimating" ? "Checking the price again" : note && (flow.phase === "idle" || flow.phase === "confirm") ? note : flow.phase === "confirm" ? flow.note
  : flow.phase === "stale" ? (flow.error ?? "Checking the price for this choice") : flow.phase === "starting" ? "Starting" : flow.phase === "error" || flow.phase === "held" ? flow.message : flowJob ? jobStatus(flowJob) : null;

function EstimateCard({ estimate, request, reference, live, conversationId, onSettled }: EstimateProps) {
  const { generation, openActorKey, authorityKey } = useAgentCapabilities(), storage = historyKey(openActorKey ?? authorityKey, conversationId, estimate.approvalKey);
  const [restored] = useState(() => readHistory(storage)), [history, setHistory] = useState(restored), [jobs, setJobs] = useState(() => new Map<GenEstimate, GenJob>());
  useLayoutEffect(() => { if (history !== restored) writeHistory(storage, history); }, [storage, history, restored]);
  const settle = useCallback((card: GenEstimate, job: GenJob) => setJobs((prev) => (prev.get(card) === job ? prev : new Map(prev).set(card, job))), []);
  useEffect(() => {
    const original = jobs.get(estimate);
    if (!original || !onSettled) return;
    const result: GenerationResults = { original, fixes: [], retries: [] };
    for (const c of history.cards) { const j = jobs.get(c.estimate); if (j?.status === "success") (c.action === "fix" ? result.fixes : result.retries).push(j); }
    onSettled(estimate, result);
  }, [estimate, jobs, history.cards, onSettled]);
  if (!generation) return <div data-testid="agent-estimate-card" className="relative rounded-xl border border-gray-800 bg-gray-900 py-2.5 pr-3 pl-16 text-xs"><NumberBadge reference={reference} />Estimate · {estimate.credits} credits · Image generation is unavailable in this mode.</div>;
  const controls = { settle, append: (card: FollowUp) => setHistory((p) => ({ ...p, cards: [...p.cards, card] })), pending: (id: string) => history.cards.some((c) => c.parentJobId === id && !jobs.has(c.estimate)), marked: (id: string) => history.good.includes(id), mark: (id: string) => setHistory((p) => ({ ...p, good: p.good.includes(id) ? p.good.filter((x) => x !== id) : [...p.good, id] })) };
  return (
    <>
      <ActiveEstimateCard reference={reference} estimate={estimate} request={request} live={live} {...controls} />
      {history.cards.map((card) => <ActiveEstimateCard key={card.estimate.approvalKey} {...card} {...controls} live={!restored.cards.some((c) => c.estimate.approvalKey === card.estimate.approvalKey)} dismiss={() => setHistory((p) => ({ ...p, cards: p.cards.filter((c) => c !== card) }))} />)}
    </>
  );
}

function ActiveEstimateCard({ estimate, request, reference, live = false, settle, append, pending, marked, mark, previousResult, dismiss }: Pick<EstimateProps, "reference" | "estimate" | "request" | "live"> & { settle: (estimate: GenEstimate, job: GenJob) => void; append: (card: FollowUp) => void; pending: (jobId: string) => boolean; marked: (jobId: string) => boolean; mark: (jobId: string) => void; previousResult?: string; dismiss?: () => void }) {
  const collection = useContext(Collection), followUp = !!dismiss, gen = useGeneration(), options = useGenOptions(), { flow } = gen;
  const [fromHistory] = useState(!live), [fresh, setFresh] = useState(live), cardKey = estimate.approvalKey;
  const shown = (flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale" || flow.phase === "held") && flow.estimate ? flow.estimate : estimate;
  const key = shown.approvalKey ?? undefined, card = useRef<HTMLDivElement>(null), rec = useKeyState(request ? key : undefined, fromHistory && key === cardKey ? "read" : "unused", card, shown.issuedAt);
  const stale = flow.phase === "stale", idle = flow.phase === "idle" || flow.phase === "confirm" || flow.phase === "error" || stale;
  const flowJob = flow.phase === "running" || flow.phase === "done" ? flow.job : null, recJob = rec?.state === "job" || rec?.state === "unconfirmed" ? rec.job : undefined, job = flowJob ?? recJob ?? null;
  const e = job ? { ...shown, provider: job.provider, model: job.model, credits: job.credits, resolution: job.resolution === undefined ? shown.resolution : job.resolution, quality: job.quality === undefined ? shown.quality : job.quality, aspect: job.aspect ?? shown.aspect, width: job.width ?? shown.width, height: job.height ?? shown.height } : shown;
  const req = flow.phase === "confirm" || flow.phase === "stale" || flow.phase === "starting" ? flow.req : request, mode = request?.mode ?? "generate";
  const expired = (fromHistory && !!request && !cardKey) || rec?.state === "expired", note = rec?.state === "unused" ? rec.note : undefined, status = estimateStatus(rec, flow, expired, note, flowJob);
  const runs = rec ? !note && (flow.phase === "confirm" || (flow.phase === "idle" && rec.state === "unused")) : flow.phase === "confirm" || (flow.phase === "idle" && fresh);

  const onRun = () => {
    if (!request) return;
    if (!runs) return void gen.ask(req ?? request, null, cardKey);
    const runReq = flow.phase === "confirm" ? flow.req : request, runEst = flow.phase === "confirm" ? flow.estimate : estimate;
    if (!runEst.approvalKey) { if (flow.phase === "confirm") return void gen.run(); setFresh(false); return void gen.start(request, estimate); }
    if (!runBody(runReq, runEst)) return void gen.ask(runReq, "Check the price again before you run it.", cardKey);
    void startKey({ key: runEst.approvalKey, req: runReq, estimate: runEst }).then((s) => { if (s.state === "unused" && s.changed) void gen.reprice(runReq, cardKey); });
  };
  const offers = idle && !expired && (!rec || rec.state === "unused"), paidOff = options?.paidRun === false, runReq = req ?? request;
  const canRun = !!request && !!rec && offers && runs && !stale && shown.allowed && !paidOff && !!runReq?.canvas?.frameId && !!key;
  useEffect(() => { if (cardKey) publishCard(cardKey, canRun && runReq && key ? { key, req: runReq, estimate: shown } : null); }, [cardKey, canRun, runReq, shown, key]);
  useEffect(() => () => void (cardKey && publishCard(cardKey, null)), [cardKey]);
  const finished = job && (job.status === "success" || job.status === "failure") && job.outcome !== "unknown" && rec?.state !== "unconfirmed" ? job : null;
  useEffect(() => { if (finished) settle(estimate, finished); }, [finished, estimate, settle]);
  const reported = useRef<string | null>(null);
  useEffect(() => { if (!collection?.key || !job || (job.status !== "success" && job.status !== "failure") || reported.current === job.id) return; reported.current = job.id; const known = reference ?? collection.references?.job(job); if (!known || known.status === "pending") collection.refresh(); }, [collection, job, reference]);

  const running = rec?.state === "starting" || flow.phase === "starting" || job?.status === "initiated" || job?.status === "in_progress";
  const preserveHeight = !!request && !expired && (!fromHistory || running), height = useRef(0);
  useLayoutEffect(() => { const el = card.current; if (!el) return; if (offers) { el.style.minHeight = ""; height.current = el.offsetHeight; } else el.style.minHeight = (preserveHeight || finished) && height.current ? `${height.current}px` : ""; }, [offers, options, shown, req, preserveHeight, finished]);
  useEffect(() => { if (followUp && !fromHistory) { card.current?.focus({ preventScroll: true }); card.current?.scrollIntoView?.({ block: "nearest" }); } }, [followUp, fromHistory]);

  const target = [e.aspect || (e.width && e.height ? `${e.width} × ${e.height}` : null), e.frame?.name || e.frame?.id || req?.canvas?.frameId || (req?.canvas ? "Canvas" : "Library")].filter(Boolean).join(" · ");
  const runLabel = runs ? `Run · ${plural(e.credits, "credit")}` : "Check price", frameText = frameNote(e);
  return (
    <div ref={card} data-testid="agent-estimate-card" tabIndex={followUp ? -1 : undefined} className={cn(CARD_BOX, "relative flex min-w-0 flex-col focus-visible:outline-2 focus-visible:outline-white/60", preserveHeight && "min-h-[222px] max-sm:min-h-[256px]")}>
      <NumberBadge reference={reference ?? (job ? collection?.references?.job(job) : undefined)} />
      {followUp && <p className="mb-1 pl-14 line-clamp-2 break-words text-white" title={request?.prompt}>{request?.prompt}</p>}
      <p data-stale={stale || undefined} className={cn("text-gray-200", !followUp && "min-h-6 pl-14 max-sm:min-h-8", stale && "opacity-50")}>Estimate · {plural(e.credits, "credit")} · {e.spentToday} of {e.dailyCap} spent today, {Math.max(0, e.dailyCap - e.spentToday)} left</p>
      <p data-testid="agent-estimate-choice" className="mt-0.5 text-muted-foreground">{e.provider} · {choiceLine(e, options)}{e.aspect && e.width && e.height ? ` · ${e.aspect} · ${e.provider === "mock" ? "" : "about "}${e.width} × ${e.height} px` : ""}{e.livePrice === false ? " · fixed price" : ""}{e.allowed ? "" : ` · not allowed: ${e.reason ?? "over the cap"}`}</p>
      {frameText && <p data-testid="agent-estimate-frame" className="mt-0.5 text-muted-foreground">{frameText}</p>}
      {job?.sizeNote && job.landing?.placed && e.frame && <p className="mt-1 text-gray-300">Frame kept at {e.frame.width} × {e.frame.height}. The original is in the library.</p>}
      {request && options && req && offers && <GenOptionsControls options={options} mode={mode} value={resolveChoice(options, mode, choiceOf(req, stale || flow.phase === "error" ? null : e))} onChange={(c) => gen.change(patchChoice(req, c), e, cardKey)} className="mt-2" />}
      {e.sendsMedia.length ? <ul className="mt-2 flex flex-col gap-1">{e.sendsMedia.map((m) => <li key={`${m.itemId}:${m.part ?? ""}`} className="flex items-center justify-between gap-2"><span className={cn("min-w-0 text-gray-300", m.itemId === previousResult ? "break-words" : "truncate")} title={m.title}>{m.itemId === previousResult ? "Sends: the previous result" : `Sends ${m.title.trim() || "an untitled item"}`}</span><RightsChip use={m.rightsUse} commercialUse={m.commercialUse} /></li>)}</ul> : <p className="mt-2 text-gray-300">Prompt only: no reference image is sent</p>}
      {request && paidOff && offers && <p data-testid="paid-run-off" role="status" className="mt-2 text-muted-foreground">{PAID_RUN_OFF_MESSAGE}</p>}
      {finished && runReq ? <GenerationResultActions key={finished.id} job={finished} request={runReq} approvalKey={key} status={jobStatus(finished)} marked={marked(finished.id)} onMark={() => mark(finished.id)} pendingQuote={pending(finished.id)} onEstimate={(next, r) => append({ estimate: next, request: r, parentJobId: finished.id, action: finished.status === "success" ? "fix" : "retry", previousResult: finished.status === "success" ? finished.itemId : previousResult })} />
        : request ? (
          <div className="flex flex-1 items-end justify-end gap-2 pt-2">
            {status && <p data-testid="agent-estimate-status" role="status" className={cn("min-w-0 flex-1 text-muted-foreground", flow.phase === "held" || rec?.state === "unconfirmed" || job?.outcome === "unknown" ? "text-amber-200" : note || flow.phase === "error" ? "whitespace-normal break-words" : job?.landing?.placed === false ? "" : "truncate")}>{status}</p>}
            {job && <ChargeNotice job={job} className="shrink-0" />}
            {flow.phase === "held" && <button type="button" data-testid="generation-held-clear" onClick={gen.clearHeld} className={SEC_PILL}>I checked</button>}
            {dismiss && (expired || offers) && <button type="button" onClick={dismiss} className="h-8 rounded-full px-3 text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-white/60 max-sm:h-11">Dismiss</button>}
            {offers && runs && !status && <span className="min-w-0 flex-1 break-words text-gray-300">Unused · {target}</span>}
            {offers && <button type="button" data-testid="agent-estimate-run" aria-label={`${runLabel} · ${target}`} disabled={stale || (runs && (!e.allowed || paidOff))} onClick={onRun} className={cn(PRIMARY_PILL, "focus-visible:outline-2 focus-visible:outline-white/60 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground")}>{runLabel}</button>}
          </div>
        ) : null}
    </div>
  );
}

function jobStatus(job: GenJob): string {
  if (job.outcome === "unknown") return "Generation outcome unknown. It may have started.";
  if (job.status === "success") {
    const sw = job.sizeNote ? ` (${job.sizeNote})` : "", placement = job.frameId ? "Placed in the frame" : "Placed on the canvas";
    if (!job.landing) return `${isMockJob(job) ? "Placeholder made (mock provider, not a real image)" : "Saved to the library"}${sw}`;
    if (job.landing.placed) return `${placement}${isMockJob(job) ? " (mock provider: a placeholder, not a real image)" : ""}${sw}`;
    const r = job.landing.reason ?? "the frame changed", text = /^made, not placed/i.test(r) ? r : `made, not placed: ${r}`;
    return `${text.charAt(0).toUpperCase() + text.slice(1)}. It is in the library.`;
  }
  return job.status === "failure" ? (job.errorCode ? GEN_ERROR_WORDS[job.errorCode] : "Failed") : "Generating";
}

export function GenerationCard({ job, reference }: { job: GenJob; reference?: ConversationRef }) {
  const running = job.status === "initiated" || job.status === "in_progress", mock = isMockJob(job);
  return (
    <div data-testid="agent-generation-card" data-status={job.status} data-placeholder={mock} className="relative flex items-center gap-2.5 rounded-xl border border-gray-800 bg-gray-900 py-2.5 pr-3 pl-16 text-xs">
      <NumberBadge reference={reference} />
      {running && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden />}
      <div className="min-w-0 flex-1">
        <p className="text-gray-200">{job.mode === "remix" ? "Remix" : "Image"} · {running ? "Generating" : job.status === "success" ? (mock ? "Placeholder (mock provider, not a real image)" : "Ready") : job.errorCode ? GEN_ERROR_WORDS[job.errorCode] : "Failed"}</p>
        <p className="truncate text-muted-foreground" title={job.prompt}>{job.prompt}</p>
        <ChargeNotice job={job} testId="agent-generation-charged" className="block" />
      </div>
      {job.status === "success" && <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="agent-generation-open" className="shrink-0 rounded-full bg-gray-800 px-3 py-1.5 text-white hover:bg-gray-700">Open</Link>}
    </div>
  );
}
