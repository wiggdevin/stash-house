"use client";
import { AGENT_MESSAGE_MAX, unscopedPath, type AgentContext, type AgentScope, type CanvasAnnotation, type Conversation } from "@stash/schema";
import { Columns2, Crosshair, ImagePlus, Loader2, Maximize2, MessageSquarePlus, Plus, Repeat2, Send, Square, X } from "lucide-react";
import { AnimatePresence, motion, MotionConfig, useIsPresent, useMotionValue, useReducedMotion } from "motion/react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { formatAnnotationsMessage, toAgentAnnotations, type CanvasNote } from "@/canvas/annotations";
import type { AnnotationsControl, SubmittedNoteRef } from "@/canvas/CanvasAnnotations";
import type { PointControl } from "@/canvas/FramePoint";
import { markLabel } from "@/canvas/point-mark";
import { VIEW_ON_CANVAS_EVENT } from "@/genui/canvas/view-event";
import { PreviewImg } from "@/lib/preview-img";
import { cn } from "@/lib/cn";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { useFocusTrap } from "@/library/focus-trap";
import { GRID_GUTTER } from "@/library/masonry";
import { SearchBar, type SearchMode } from "@/library/SearchBar";
import { onOpenAgentDock } from "@/library/hotkeys";
import { userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { activityOf, announcement, continueOffered, ModelPicker, ThreadBody, ThreadHeader, useChatController } from "../ChatPanel";
import { toggleFollowAgent, useFollowAgent } from "../client-bridge-ui";
import "@/ui/dock.css";
import { Button, IconButton, Tooltip } from "@/ui";
import { frameToStop, getSession, interruptedFrame, openFrameRun, resetSession, sendBlocked, sendTarget, startChat, stopChat, type ChatSession, type FrameRun, type SendTarget, type ThreadOpKind } from "../store";
import { turnText } from "../thread";
import { registerDockThreadActions, type DockThreadActions } from "../thread-actions";
import { PageSender, type PageAsk } from "../PutInPage";
import { Collection, CollectionBar, useCollection } from "../thread/collection";
import { coverSrc } from "../thread/ResultCard";
import { usePictures, type DraftInput } from "./Pictures";
import { registerDraft } from "./canvas-draft";
import { codePointLength, Composer, rowsOf, type ComposerTool } from "./Composer";
import { DesignLoop, useDesignLoop } from "./DesignLoop";
import { ImageForm, type MakeConfig } from "./ImageForm";
import { MatrixMark, type MarkPattern } from "./MatrixMark";
import { growLayout, motionProps, panelMotion, pinLayout, REDUCED, scrimTransition, sheetMotion, shellLayout, slotMotion, stubMotion, swapMotion } from "./motion";
import { useSheetDrag } from "./Sheet";
import { isOpen, useDockState, type DockView, type FocusTarget } from "./useDockState";
import { DonePill, WorkingPill } from "./WorkingPill";

export interface Stub { id: string; label: string; cover: string | null; }
type FrameChoice = FrameRun["frame"];
type SiteSelectionContext = NonNullable<AgentContext["siteSelection"]>;
export type SendCheck = { ok: false; line: string } | { ok: true; selection: SiteSelectionContext; confirm: () => string | null };
type Box = { left: number; top: number; width: number; height: number };

export const PIN_WIDTH = 400, NARROW = 640, DONE_MS = 6000;
const PENDING_LINE: Record<ThreadOpKind, string> = { restore: "Loading your last chat…", open: "Opening chat…", delete: "Deleting chat…", rename: "Renaming chat…" };
const ESC_POPOVERS = '[data-testid="agent-more-options"], [data-testid="agent-more"][aria-expanded="true"], [data-testid="estimate-confirm"], [data-testid="make-settings"], [data-testid="make-settings-chip"][aria-expanded="true"], [data-testid="agent-save-picker"], [data-testid="canvas-confirm"], [data-testid="agent-fix-form"], [data-testid="agent-thread-rename"], [data-testid="agent-delete-confirm"]';
const SCRIM_CLEAR = "[data-testid=maker-inspector], [data-testid^=canvas-live-panel-], [data-testid=selection-bar]";
const ID_ATTRS = ["id", "for", "data-testid", "aria-labelledby", "aria-describedby", "aria-controls", "href", "tabindex"];

const PIN_KEY = "stash.library.pin.v1";
function rememberPin(edge: "side" | "bottom" | null) {
  try {
    if (edge) localStorage.setItem(PIN_KEY, edge);
    else localStorage.removeItem(PIN_KEY);
  } catch { /* Storage may be disabled. */ }
}

interface DockShellProps {
  librarySearch?: boolean;
  agentEnabled?: boolean;
  libraryDraft?: RefObject<DraftInput | null>;
  frame?: FrameChoice; point?: PointControl; annotations?: AnnotationsControl; scope: AgentScope; title: string;
  getContext: (excluded: ReadonlySet<string>, checkedSiteSelection?: SiteSelectionContext | null, submittedAnnotations?: readonly CanvasAnnotation[]) => AgentContext;
  checkSend?: () => null | Promise<SendCheck>; suggestions?: readonly string[]; stubs?: readonly Stub[]; contextLine?: ReactNode; countLabel?: string | null;
  placeholder: string; anchorRef?: RefObject<HTMLElement | null>; insetLeft?: number; bottom: { wide: number; narrow: number };
  canPin?: boolean; hidden?: boolean; trapOver?: string; make?: MakeConfig; inputRef?: RefObject<HTMLTextAreaElement | null>;
  confirm?: ReactNode; status?: ReactNode; kbd?: string | null; openRequest?: number; onOpenChange?: (open: boolean) => void; onPinnedChange?: (pinned: boolean) => void;
  closeRequest?: number; makeRequest?: number; hotkey?: boolean; loopTargetExists?: (id: string) => boolean; onViewPlaced?: (nodeIds: readonly string[]) => void;
  autonomy?: { on: boolean; toggle: () => void };
}

function useAnchorBox(anchorRef?: RefObject<HTMLElement | null>): Box | null {
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    const el = anchorRef?.current ?? null;
    const read = () => { const r = el?.getBoundingClientRect(), next = { left: r?.width ? r.left : 0, top: r?.height ? r.top : 0, width: r?.width || window.innerWidth, height: r?.height || window.innerHeight }; setBox((b) => (b && b.left === next.left && b.top === next.top && b.width === next.width && b.height === next.height ? b : next)); };
    read();
    const ro = typeof ResizeObserver === "undefined" || !el ? null : new ResizeObserver(read);
    if (el) ro?.observe(el);
    window.addEventListener("resize", read);
    return () => { ro?.disconnect(); window.removeEventListener("resize", read); };
  }, [anchorRef]);
  return box;
}
// The board and library bars both wrap as the selection changes.
function useSelectionInset(active: boolean) {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    if (!active) return;
    let bar: Element | null = null;
    // Read height only. Its position may still reflect the previous pin during unpin.
    const measure = () => setInset(bar ? bar.getBoundingClientRect().height + 8 : 0);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const findBar = () => {
      const current = document.querySelector('[data-testid="selection-bar"]');
      if (current === bar) return;
      resize?.disconnect();
      bar = current;
      if (bar) resize?.observe(bar);
      measure();
    };
    const observer = new MutationObserver(findBar);
    observer.observe(document.body, { childList: true, subtree: true });
    findBar();
    measure();
    window.addEventListener("resize", measure);
    return () => { resize?.disconnect(); observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [active]);
  return active ? inset : 0;
}

function useBump(val: number, onBump: () => void) {
  const last = useRef(val), fn = useRef(onBump); fn.current = onBump;
  useEffect(() => { if (val !== last.current) { last.current = val; fn.current(); } }, [val]);
}
function Scrim({ origin, transition }: { origin: { left: number; top: number }; transition: object }) {
  const id = useId().replace(/:/g, "");
  const read = () => [...document.querySelectorAll(SCRIM_CLEAR)].flatMap((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? [{ x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height }] : []; });
  const [holes, setHoles] = useState(() => (typeof document === "undefined" ? [] : read()));
  useEffect(() => {
    let raf = 0, last = "";
    const tick = () => { const next = read(), k = JSON.stringify(next); if (k !== last) { last = k; setHoles(next); } raf = requestAnimationFrame(tick); };
    tick(); return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin.left, origin.top]);
  return (
    <motion.svg key="scrim" aria-hidden data-testid="agent-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={transition} className="pointer-events-none absolute inset-0 size-full text-black dark:text-[rgb(var(--base-black))]">
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="1" x2="0" y2="0"><stop offset="0" stopColor="currentColor" stopOpacity="0.6" /><stop offset="0.5" stopColor="currentColor" stopOpacity="0" /></linearGradient>
        <mask id={`m${id}`}><rect width="100%" height="100%" fill="#fff" />{holes.map((h, i) => <rect key={i} data-hole x={h.x} y={h.y} width={h.w} height={h.h} rx={16} fill="#000" />)}</mask>
      </defs>
      <rect width="100%" height="100%" fill={`url(#g${id})`} mask={`url(#m${id})`} />
    </motion.svg>
  );
}

export function DockShell(props: DockShellProps) {
  const { scope, title, getContext, checkSend, point, annotations, suggestions = [], stubs = [], contextLine, countLabel, placeholder, anchorRef, insetLeft = 0, bottom, canPin = false, hidden = false, trapOver, make, confirm, status, kbd, openRequest = 0, onOpenChange, onPinnedChange, closeRequest = 0, makeRequest = 0, hotkey = false, onViewPlaced, autonomy } = props;
  const { librarySearch = false, agentEnabled = true } = props;
  const followOn = useFollowAgent();
  const reduced = !!useReducedMotion(), [state, dispatch, stateRef] = useDockState(undefined, librarySearch), open = isOpen(state), [everOpened, setEverOpened] = useState(false);
  useEffect(() => { if (open) setEverOpened(true); }, [open]);
  // A workspace can navigate into the library with a compact chat already open.
  useLayoutEffect(() => {
    if (librarySearch && state.view === "focus") dispatch({ type: "close" });
  }, [librarySearch, state.view, dispatch]);
  const ctl = useChatController(scope, agentEnabled && (everOpened || open || !!annotations?.notes.length)), { session, notice, setNotice } = ctl;
  const loopCanvas = props.loopTargetExists && scope.type === "canvas" ? scope.canvasId : undefined, loop = useDesignLoop(loopCanvas, ctl.models);
  const busy = session.busy || loop.busy, composingLoop = loop.open && (loop.busy || !loop.progress.seats.length);
  const collection = useCollection(session), currentCollection = useRef(collection); currentCollection.current = collection;
  const firstUser = session.turns.find((t) => t.role === "user"), canvasTitle = firstUser ? userMessageLine(firstUser.text).trim().split(/\s+/).slice(0, 10).join(" ").slice(0, 200) : "";
  const hasThread = useCallback(() => getSession(scope).turns.length > 0, [scope]);

  const [imageOpen, setImageOpen] = useState(false), [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set()), [instantExit, setInstantExit] = useState(false), [dragGen, setDragGen] = useState(0), [fadeIn, setFadeIn] = useState(false), [hold, setHold] = useState(false);
  const [hostSheetOpen, setHostSheetOpen] = useState(false), [overTrap, setOverTrap] = useState(false);
  const [preferredEdge, setEdge] = useState<"side" | "bottom">("side");
  const box = useAnchorBox(anchorRef), narrow = (box?.width ?? 1024) < NARROW, edge = narrow ? "bottom" : preferredEdge;
  const pinned = state.pinned, bottomPin = pinned && edge === "bottom", sidePin = pinned && !bottomPin, sheet = !loop.open && narrow && state.view === "thread" && !pinned, kb = useKeyboardInset(narrow && (open || librarySearch));

  const readPin = useRef(false);
  useLayoutEffect(() => {
    if (!canPin || !box || readPin.current || scope.type !== "library") return;
    readPin.current = true;
    if (narrow) return;
    try {
      const saved = localStorage.getItem(PIN_KEY);
      if (saved !== "side" && saved !== "bottom") return;
      setEdge(saved);
      dispatch({ type: "pin" });
    } catch { /* Fall back to floating. */ }
  }, [canPin, box, narrow, scope.type, dispatch]);

  const selectionInset = useSelectionInset(open && !pinned && scope.type === "library");
  const asideRef = useRef<HTMLElement>(null), toggleRef = useRef<HTMLButtonElement>(null), expandedFromButton = useRef(false), ownInput = useRef<HTMLTextAreaElement>(null), inputRef = props.inputRef ?? ownInput, [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(() => { const el = document.createElement("div"); el.dataset.agentDockRoot = ""; document.body.appendChild(el); setContainer(el); return () => el.remove(); }, []);
  useEffect(() => {
    const host = anchorRef?.current?.parentElement;
    if (!host || typeof MutationObserver === "undefined") return;
    const read = () => setHostSheetOpen(host.hasAttribute("data-sheet-open")); read();
    const mo = new MutationObserver(read); mo.observe(host, { attributes: true, attributeFilter: ["data-sheet-open"] }); return () => mo.disconnect();
  }, [anchorRef]);
  useEffect(() => {
    if (!open || !trapOver) return;
    const check = () => setOverTrap(window.innerWidth < 640 || !!document.querySelector(trapOver)); check();
    window.addEventListener("resize", check); const mo = new MutationObserver(check); mo.observe(document.body, { childList: true, subtree: true });
    return () => { window.removeEventListener("resize", check); mo.disconnect(); };
  }, [open, trapOver]);

  const pending = useRef<{ t: NonNullable<FocusTarget>; left: number } | null>(null), [, bump] = useState(0);
  const apply = useCallback((t: FocusTarget, steal = true) => {
    if (!t) return;
    const at = document.activeElement;
    if (!steal && at && at !== document.body && !asideRef.current?.contains(at)) return;
    if (t === "blur") { if (at instanceof HTMLElement && asideRef.current?.contains(at)) at.blur(); return; }
    pending.current = { t, left: 2 }; bump((n) => n + 1);
  }, []);
  const collapse = useCallback((type: "collapse" | "esc") => { const next = dispatch({ type }); apply(sheet && expandedFromButton.current && stateRef.current.view === "focus" ? "expand" : next); expandedFromButton.current = false; }, [apply, dispatch, sheet, stateRef]);

  const visible = stubs.filter((s) => !excluded.has(s.id)), exclude = (id: string) => setExcluded((s) => new Set([...s, id])), stubSig = stubs.map((s) => s.id).join("|");
  useEffect(() => setExcluded(new Set()), [stubSig]);

  const frame = scope.type === "canvas" ? props.frame : undefined, drafts = useRef(new Map<string, string>());
  const switchDraft = (from: string | null, to: string) => { if (ctl.draft) drafts.current.set(from ?? "", ctl.draft); ctl.setDraft(drafts.current.get(to) ?? ""); drafts.current.delete(to); };
  const choice = useFrameChoice(session, frame, !!ctl.draft.trim(), setNotice), showStop = session.busy && !choice.second && !choice.full, sendDisabled = choice.full || (choice.second && !choice.on);
  const lastTurn = session.turns.at(-1), continueHere = !!frame && interruptedFrame(lastTurn) === frame.id && !collection.picked.length, wasArmed = useRef(false);
  useEffect(() => { if (wasArmed.current && !point?.armed) { setNotice(null); if (point?.mark && !narrow) inputRef.current?.focus({ preventScroll: true }); } wasArmed.current = !!point?.armed; }, [point?.armed, point?.mark, narrow, inputRef, setNotice]);

  const pictures = usePictures();
  const [resume] = useState(() => props.libraryDraft?.current);
  useEffect(() => {
    if (resume) {
      ctl.setDraft(resume.text);
      if (resume.files.length) pictures.add(resume.files);
    }
    // Rehydrate once on return from a canvas, using fresh handles.
  }, [resume]);
  useLayoutEffect(() => {
    if (props.libraryDraft) props.libraryDraft.current = { text: ctl.draft, files: pictures.entries.map(p => p.file) };
  }, [props.libraryDraft, ctl.draft, pictures.entries]);
  useEffect(() => {
    if (!agentEnabled) return;
    const receive = (e: Event) => {
      const { text, files, canvasId } = (e as CustomEvent<DraftInput>).detail;
      if (canvasId !== (scope.type === "canvas" ? scope.canvasId : undefined) || composingLoop) return;
      e.preventDefault();
      ctl.setDraft(old => !old || old === text ? text : text ? old + "\n" + text : old);
      pictures.add(files);
      ctl.setView("thread");
      setInstantExit(false);
      dispatch({ type: "open", via: "key", thread: true });
      apply("composer");
    };
    window.addEventListener("stash:ask-draft", receive);
    return () => window.removeEventListener("stash:ask-draft", receive);
  }, [agentEnabled, scope, composingLoop, ctl, pictures, dispatch, apply]);

  const blocked = sendBlocked(session), checking = useRef(false), waitingRef = useRef<SendTarget | null>(null), [waiting, setWaiting] = useState(false);
  const liveNotesRef = useRef(annotations?.notes);
  liveNotesRef.current = annotations?.notes;
  const cancelWaiting = useCallback(() => { waitingRef.current = null; checking.current = false; setWaiting(false); }, []);

  const sendNow = (text: string, checked: SiteSelectionContext | null | undefined, target: SendTarget, batchSnapshot?: { annotations: readonly CanvasAnnotation[]; refs: readonly SubmittedNoteRef[] }, rawDraft = text) => {
    const problem = point?.check();
    if (problem) return setNotice(problem);
    if (point?.mark) target.point = { mark: point.mark, check: point.check, accepted: point.clear };
    if (batchSnapshot?.refs.length && !target.frame) {
      const prevAccepted = target.accepted;
      const refs = batchSnapshot.refs;
      target.accepted = () => { prevAccepted?.(); annotations?.removeSubmitted(refs); };
    }
    // Always said, so the server never answers for the header: off here is off, whatever its own default is.
    target.autonomous = autonomy?.on === true;
    const run = startChat(scope, text, getContext(excluded, checked, batchSnapshot?.annotations), target, collection.picked);
    if (!run) return setNotice("Not sent: the chat changed. Your message is still here.");
    if (target.pictures?.length) pictures.sent(target.pictures.map((p) => p.id));
    setNotice(null);
    if (!target.frame) { ctl.setDraft((d) => (d === rawDraft ? "" : d)); setExcluded(new Set()); }
    ctl.setView("thread");
    const focus = dispatch({ type: "send" });
    // An async selection check may already have changed the focused Send into Stop.
    if (!asideRef.current?.querySelector("[data-composer-action]:focus")) apply(focus);
    void run.then(({ end, withdraw, notice: n, completed, refused }) => {
      if (refused && target.pictures?.length) pictures.refused(target.pictures);
      const cur = currentCollection.current;
      if (completed && collection.picked.length && cur.key === collection.key) cur.select(cur.picked.filter((p) => !collection.picked.includes(p)));
      if (target.frame) {
        // Its text never left the box, so its pictures come back beside it, next to any added since.
        if (end === "invalid" && target.pictures?.length) pictures.add(target.pictures.map(p => p.file));
        if (n) setNotice(n);
        return;
      }
      if (end === "ended") {
        if (point?.mark) point.clear();
        if (completed && batchSnapshot?.refs.length) annotations?.removeSubmitted(batchSnapshot.refs);
        return;
      }
      const back = !live.current.text.trim();
      if (back && !pictures.hasDraft()) {
        withdraw(); ctl.setDraft(rawDraft);
        if (target.pictures?.length) pictures.add(target.pictures.map(p => p.file));
      }
      if (end === "invalid") return setNotice(n ?? "Check your picks.");
      setNotice(end === "busy" ? "This canvas is answering in another tab." : back ? "That chat was deleted in another tab. This is a new chat; your message is back." : "That chat was deleted in another tab. This is a new chat.");
    });
  };
  const send = (text = ctl.draft, continuing = false, attach = false, overrideNotes?: readonly CanvasNote[], pictureKeys?: readonly number[]) => {
    const batchNotes = overrideNotes ? [...overrideNotes] : attach && !continuing && annotations?.notes.length ? [...annotations.notes] : [];
    const batchSnapshot = batchNotes.length
      ? { annotations: toAgentAnnotations(batchNotes), refs: batchNotes.map((n) => ({ id: n.id, rev: n.rev })) }
      : undefined;
    const outgoing = batchNotes.length ? formatAnnotationsMessage(batchNotes, text) : text;
    const picturesBlocked = attach && (pictureKeys ? pictures.entries.some((p) => pictureKeys.includes(p.key) && !p.id) : pictures.blocked);
    const attachedPictures = attach
      ? (pictureKeys ? pictures.ready.filter((p) => pictureKeys.includes(p.key)) : pictures.ready)
      : [];
    if (picturesBlocked || (!outgoing.trim() && !attachedPictures.length) || codePointLength(outgoing) > AGENT_MESSAGE_MAX || showStop || sendDisabled || checking.current || sendBlocked(getSession(scope))) return;
    const target = sendTarget(scope);
    if (attach) target.pictures = attachedPictures;
    // Multi-note canvas annotations run on the main canvas agent rather than a single-frame parallel fence.
    if (!batchSnapshot && (continuing ? continueHere : choice.on) && frame) Object.assign(target, { frame, newFrameThread: !continuing && choice.newThread, checkFrame: choice.check, accepted: () => { choice.clear(); ctl.setDraft((d) => (d === text ? "" : d)); setNotice(null); setExcluded(new Set()); } });
    const check = checkSend?.();
    if (!check) return sendNow(outgoing, checkSend ? null : undefined, target, batchSnapshot, text);
    checking.current = true; waitingRef.current = target; setWaiting(true);
    const done = () => (waitingRef.current === target ? (cancelWaiting(), true) : false);
    void check.then((r) => { if (!done()) return; const line = r.ok ? r.confirm() : r.line; if (line) setNotice(line); else if (r.ok) {
      // A picture or note removed while this waited stays removed; with nothing left to say, nothing is sent.
      if (target.pictures) target.pictures = pictures.held(target.pictures);
      let finalOutgoing = outgoing, finalBatchSnapshot = batchSnapshot;
      if (batchNotes.length) {
        const allowed = new Set(batchNotes.map((n) => n.id));
        const liveBatch = (liveNotesRef.current ?? []).filter((n) => allowed.has(n.id));
        finalBatchSnapshot = liveBatch.length
          ? { annotations: toAgentAnnotations(liveBatch), refs: liveBatch.map((n) => ({ id: n.id, rev: n.rev })) }
          : undefined;
        finalOutgoing = liveBatch.length ? formatAnnotationsMessage(liveBatch, text) : text;
      }
      if (finalOutgoing.trim() || target.pictures?.length) sendNow(finalOutgoing, r.selection, target, finalBatchSnapshot, text);
    } }, () => void done());
  };

  // The picture row's button: an ordinary message about that page's frame. It leaves the draft, the picks and an armed
  // point alone, and never becomes a frame's own chat.
  const putInPage = ({ text, frameId, itemIds, refs }: PageAsk) => {
    if (busy || showStop || sendDisabled || checking.current || sendBlocked(getSession(scope))) return;
    if (!frameId) return setNotice("That page is no longer on this canvas.");
    const { picks: _picks, siteSelection: _selection, ...context } = getContext(new Set(), null);
    const run = startChat(scope, text, { ...context, selectedNodeIds: [frameId], itemIds }, { ...sendTarget(scope), autonomous: autonomy?.on === true }, refs);
    if (!run) return setNotice("Not sent: the chat changed.");
    setNotice(null); ctl.setView("thread"); dispatch({ type: "send" });
    void run.then(({ end, withdraw, notice: n }) => {
      if (end === "ended") return;
      withdraw();
      setNotice(end === "invalid" ? n ?? "Check those pictures." : end === "busy" ? "This canvas is answering in another tab." : "That chat was deleted in another tab. This is a new chat.");
    });
  };

  // Only an explicit Ask can arm a picture send. Discard the intent if the
  // draft, attachment, thread or capability changes during the upload.
  const pendingAsk = useRef<{ file: File; text: string; draft: string; target: SendTarget } | null>(null);
  useEffect(() => {
    const request = pendingAsk.current;
    if (!request) return;
    const current = sendTarget(scope);
    const entry = pictures.entries[0];
    if (!agentEnabled || !open || busy || ctl.draft !== request.draft || current.epoch !== request.target.epoch ||
        current.conversationId !== request.target.conversationId || pictures.entries.length !== 1 ||
        entry?.file !== request.file || entry.error) {
      pendingAsk.current = null;
      return;
    }
    if (!entry.id || blocked) return;
    pendingAsk.current = null;
    send(request.text, false, true);
  });

  const threadCtl = {
    ...ctl,
    openConversation: async (c: Conversation) => { const previous = getSession(scope).conversationId, result = await ctl.openConversation(c); if (result === "opened" && c.id !== previous) { pendingBatchSubmit.current = null; live.current.point?.clear(); choice.clear(); if (drafts.current.has(c.id) || session.frames.some((r) => r.conversationId === c.id)) switchDraft(previous, c.id); } return result; },
    deleteConversation: async (id: string) => { const isCur = getSession(scope).conversationId === id, ok = await ctl.deleteConversation(id); if (ok) drafts.current.delete(id); if (ok && isCur) { pendingBatchSubmit.current = null; live.current.point?.clear(); apply("composer"); } return ok; },
  };
  const [agentFresh, setAgentFresh] = useState(false);
  const startFresh = () => { pendingBatchSubmit.current = null; cancelWaiting(); setNotice(null); point?.clear(); choice.clear(); resetSession(scope); const kept = drafts.current.get(""); if (kept !== undefined && !ctl.draft) { ctl.setDraft(kept); drafts.current.delete(""); } };
  const newChat = () => { startFresh(); ctl.setView("thread"); inputRef.current?.focus(); };
  const hostActions = useRef<DockThreadActions | null>(null);
  hostActions.current = { open: async (c) => { if (!loop.busy) loop.setOpen(false); const r = await threadCtl.openConversation(c); if (r !== "stale") apply(dispatch({ type: "open", thread: hasThread() })); return r; }, newChat: () => { if (!loop.busy) loop.setOpen(false); newChat(); apply(dispatch({ type: "open", thread: false })); apply("composer"); }, startFresh, remove: threadCtl.deleteConversation };
  useEffect(() => agentEnabled ? registerDockThreadActions(scope, { open: (c) => hostActions.current!.open(c), newChat: () => hostActions.current!.newChat(), startFresh: () => { hostActions.current!.startFresh(); setAgentFresh(true); }, remove: (id) => hostActions.current!.remove(id) }) : undefined, [scope, agentEnabled]);
  const stop = useCallback(() => { pendingBatchSubmit.current = null; if (loop.busy) return loop.stop(); if (choice.full) return; cancelWaiting(); stopChat(scope, choice.stop); dispatch({ type: "stop" }); }, [scope, dispatch, cancelWaiting, choice.stop, choice.full, loop.busy, loop.stop]);

  useEffect(() => { if (busy) setAgentFresh(false); apply(dispatch({ type: "busy", busy }), false); }, [busy, dispatch, apply]);
  const liveTurn = useRef<string | null>(null), lastFrameRun = useRef<AbortController | null>(null), lastThread = useRef(session.thread);
  useEffect(() => { const was = lastThread.current; lastThread.current = session.thread; if (was === "loading" && session.thread === "ready" && session.turns.length > 0 && stateRef.current.view === "focus" && !live.current.text.trim()) apply(dispatch({ type: "openThread" }), false); }, [session.thread, session.turns.length, dispatch, apply, stateRef]);
  useEffect(() => { if (state.view !== "done") { setHold(false); return; } if (hold) return; const t = setTimeout(() => apply(dispatch({ type: "doneTimeout" }), false), DONE_MS); return () => clearTimeout(t); }, [state.view, hold, dispatch, apply]);
  useEffect(() => (scope.type === "canvas" && !hidden ? registerDraft(scope.canvasId, (draft) => { if (ctl.draft && ctl.draft !== draft) throw new Error("The composer already has an unsent draft."); ctl.setDraft(draft); setInstantExit(false); apply(dispatch({ type: "open", via: "key", thread: hasThread() })); }) : undefined), [scope, hidden, ctl.draft, ctl.setDraft, dispatch, apply, hasThread]);

  useBump(openRequest, () => { if (openRequest) apply(dispatch({ type: "open", thread: hasThread() })); });
  useBump(makeRequest, () => {
    if (!makeRequest || !make || loop.busy) return;
    loop.setOpen(false); setImageOpen(true); if (!isOpen(stateRef.current)) dispatch({ type: "open" });
    let left = 30;
    const step = () => { const f = asideRef.current?.querySelector<HTMLTextAreaElement>('[data-testid="prompt-input"]'); if (!f) return void (--left > 0 && requestAnimationFrame(step)); f.focus({ preventScroll: true }); if (make.selectPrompt) f.select(); };
    requestAnimationFrame(step);
  });
  useBump(closeRequest, () => { if (stateRef.current.pinned) { setInstantExit(true); dispatch({ type: "unpin" }); } apply(dispatch({ type: "close" }), false); });
  const pendingBatchSubmit = useRef<{ draft: string; noteIds: string[]; target: SendTarget; pictureKeys: number[] } | null>(null);
  const submitAnnotations = () => {
    if (!annotations?.notes.length) return;
    loop.setOpen(false);
    if (imageOpen) closeImage();
    setInstantExit(false);
    dispatch({ type: "open", via: "pointer", thread: true });
    const pictureKeys = pictures.entries.map((p) => p.key);
    const snapshot = { draft: ctl.draft, noteIds: annotations.notes.map((n) => n.id), target: sendTarget(scope), pictureKeys };
    const snapshotPicturesBlocked = pictures.entries.some((p) => pictureKeys.includes(p.key) && !p.id);
    if (sendBlocked(getSession(scope)) || snapshotPicturesBlocked || busy || waiting) {
      pendingBatchSubmit.current = snapshot;
      return;
    }
    send(snapshot.draft, false, true, [...annotations.notes], snapshot.pictureKeys);
  };
  useBump(annotations?.submitRequest ?? 0, submitAnnotations);
  useEffect(() => {
    const queued = pendingBatchSubmit.current;
    if (!queued) return;
    const current = sendTarget(scope);
    const liveNotes = (annotations?.notes ?? []).filter((n) => queued.noteIds.includes(n.id));
    if (!liveNotes.length || current.epoch !== queued.target.epoch || current.conversationId !== queued.target.conversationId) {
      pendingBatchSubmit.current = null;
      return;
    }
    const queuedPicturesBlocked = pictures.entries.some((p) => queued.pictureKeys.includes(p.key) && !p.id);
    if (blocked || busy || waiting || queuedPicturesBlocked) return;
    pendingBatchSubmit.current = null;
    send(queued.draft, false, true, liveNotes, queued.pictureKeys);
  });
  useEffect(() => (hotkey ? onOpenAgentDock(() => { setInstantExit(false); apply(dispatch({ type: "open", via: "key", thread: hasThread() })); }) : undefined), [hotkey, dispatch, apply, hasThread]);
  useLayoutEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);
  useLayoutEffect(() => { onPinnedChange?.(sidePin); }, [sidePin, onPinnedChange]);
  const wasNarrow = useRef(narrow);
  useEffect(() => {
    if (!wasNarrow.current && narrow && pinned && preferredEdge === "side") dispatch({ type: "unpin" });
    wasNarrow.current = narrow;
  }, [narrow, pinned, preferredEdge, dispatch]);

  const narrowRef = useRef(narrow); narrowRef.current = narrow;
  useEffect(() => { const onView = () => { if (narrowRef.current) apply(dispatch({ type: "close" }), false); }; window.addEventListener(VIEW_ON_CANVAS_EVENT, onView); return () => window.removeEventListener(VIEW_ON_CANVAS_EVENT, onView); }, [dispatch, apply]);

  const pathname = unscopedPath(usePathname() ?? "/"), itemView = pathname?.startsWith("/i/") ? pathname.slice(3) : null;
  const beforeItem = useRef<{ view: DockView; pinned: boolean; item: string } | null>(null), focusCard = useRef<string | null>(null);
  useEffect(() => {
    const s = stateRef.current;
    if (itemView !== null) { if (beforeItem.current || !isOpen(s)) return; beforeItem.current = { view: s.view, pinned: s.pinned, item: itemView }; if (s.pinned) dispatch({ type: "unpin" }); dispatch({ type: "close" }); return; }
    const b = beforeItem.current;
    if (!b) return;
    beforeItem.current = null;
    dispatch(b.pinned ? { type: "pin" } : b.view === "thread" ? { type: "openThread" } : { type: "open", thread: hasThread() });
    try { focusCard.current = decodeURIComponent(b.item); } catch { focusCard.current = b.item; }
  }, [itemView, dispatch, stateRef, hasThread]);
  useEffect(() => { const id = focusCard.current; if (!id || !open) return; focusCard.current = null; ([...(container?.querySelectorAll<HTMLElement>('[data-testid="agent-result-card"]') ?? [])].find((c) => c.dataset.itemId === id) ?? inputRef.current)?.focus(); });

  const ping = useCallback(() => asideRef.current?.dispatchEvent(new Event("transitionend", { bubbles: true })), []);
  const viewKey = `${state.view}:${rowsOf(ctl.draft)}:${imageOpen}`;
  useEffect(() => { const raf = requestAnimationFrame(ping); return () => cancelAnimationFrame(raf); }, [open, pinned, box, container, viewKey, ping]);

  const text = ctl.draft, live = useRef({ text, busy: busy || waiting, imageOpen, make, point }); live.current = { text, busy: busy || waiting, imageOpen, make, point };
  const closeImage = useCallback(() => { setImageOpen(false); live.current.make?.onClose?.(); }, []);
  useEffect(() => { if (!open && live.current.imageOpen) closeImage(); }, [open, closeImage]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ".") { if (live.current.busy) { e.preventDefault(); stop(); } return; }
      const aside = asideRef.current, at = document.activeElement;
      if (e.isComposing || e.keyCode === 229 || (librarySearch && !isOpen(stateRef.current))) return;
      if (e.key !== "Escape" || !aside || !at || !aside.contains(at) || at.closest(ESC_POPOVERS)) return;
      e.stopPropagation(); e.preventDefault();
      if (live.current.imageOpen) { closeImage(); apply("tools"); } else collapse("esc");
    };
    const onDown = (e: PointerEvent) => {
      const s = stateRef.current, t = e.target;
      if (s.pinned || (s.view !== "focus" && s.view !== "thread") || !(t instanceof Element)) return;
      if (asideRef.current?.contains(t) || t.closest('[data-hotkey-boundary], [data-testid="canvas-point-surface"], [data-testid="canvas-annotate-surface"]')) return;
      apply(dispatch({ type: "outside", draftEmpty: !live.current.text.trim() && !(live.current.imageOpen && !!live.current.make?.value.trim()) }), false);
    };
    document.addEventListener("keydown", onKey, true); document.addEventListener("pointerdown", onDown, true);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("pointerdown", onDown, true); };
  }, [collapse, stop, closeImage, dispatch, apply, stateRef, librarySearch]);

  const trap = open && !pinned && (sheet || (!!trapOver && overTrap));
  useFocusTrap(asideRef, trap && !!container && !hostSheetOpen, toggleRef);
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    const pick = (id: string) => asideRef.current?.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const el = p.t === "composer" ? inputRef.current : p.t === "tools" ? pick("agent-tools-toggle") : p.t === "expand" ? pick("agent-expand") : p.t === "capsule" ? toggleRef.current : p.t === "open" ? (pick("agent-open") ?? pick("agent-stop")) : p.t === "stop" ? pick("agent-stop") : p.t === "view" ? pick("agent-view") : null;
    if (el || --p.left <= 0) pending.current = null;
    if (p.t === "capsule" && librarySearch) { pending.current = null; inputRef.current?.blur(); }
    else el?.focus({ preventScroll: true });
  });

  const drag = useSheetDrag(() => { setInstantExit(true); setFadeIn(true); setDragGen((n) => n + 1); apply(dispatch({ type: "esc" })); }, reduced);
  useEffect(() => { if (!sheet) drag.y.set(0); }, [sheet, drag.y]);

  const activity = loop.open ? { ...activityOf([]), verb: loop.stopping ? "Stopping…" : "Design loop", toolLine: loop.counter } : choice.stop ? { ...activityOf(choice.stop.turns), toolLine: choice.stop.frame.name } : activityOf(session.turns);
  const view = state.view, pillKind = librarySearch || pinned || view === "focus" || view === "thread" ? "composer" : view === "working" ? "working" : view === "done" ? "done" : "capsule";
  const panelShown = pinned || view === "focus" || view === "thread", panelTall = !loop.open && (pinned || view === "thread"), pendingTurn = choice.stop?.turns.at(-1) ?? lastTurn;
  if (choice.stop) lastFrameRun.current = choice.stop.controller; else if (session.busy) lastFrameRun.current = null;
  const endedRow = !session.busy && lastFrameRun.current ? session.frames.find((r) => !r.live && r.controller === lastFrameRun.current) : undefined;
  const endedTurn = endedRow ? endedRow.turns.at(-1) : lastTurn, ended = endedRow ? activityOf(endedRow.turns) : activity;
  // The agent started a new chat while the dock was closed: there is no reply here to report on.
  const freshChat = agentFresh && !loop.open && !endedTurn;
  const outcome = loop.open ? loop.outcome : freshChat ? "done" : endedTurn?.role === "assistant" && endedTurn.status === "done" ? "done" : endedTurn?.role === "assistant" && endedTurn.status === "stopped" ? "stopped" : "error";
  if (session.busy) liveTurn.current = lastTurn?.id ?? null;
  const threadLine = view === "focus" && !panelTall && lastTurn ? { last: (lastTurn.role === "user" ? userMessageLine(lastTurn.text) : turnText(lastTurn)).replace(/\s+/g, " ").trim().slice(0, 140) } : null;
  const pattern: MarkPattern = view === "done" && outcome === "done" ? "done" : busy && !panelTall ? activity.pattern : "idle";

  const lastPinned = useRef(pinned), pinMoved = lastPinned.current !== pinned;
  useEffect(() => { lastPinned.current = pinned; }, [pinned]);
  const panelLayout = pinMoved ? pinLayout(reduced) : growLayout(reduced), [pillPinMove, setPillPinMove] = useState(false);
  if (pinMoved && !reduced && !pillPinMove) setPillPinMove(true);
  const slotHeight = useMotionValue<number | string>("auto"), [trayH, setTrayH] = useState(0), trayRo = useRef<ResizeObserver | null>(null);
  const [customThreadH, setCustomThreadH] = useState<number | null>(null), [resizing, setResizing] = useState(false);
  const resizeDrag = useRef<{ id: number; startY: number; startH: number; lastY: number; lastT: number; vy: number; expanded: boolean } | null>(null);
  const trayRef = useCallback((el: HTMLDivElement | null) => { trayRo.current?.disconnect(); trayRo.current = null; if (!el) return; setTrayH(el.offsetHeight); if (typeof ResizeObserver !== "undefined") { trayRo.current = new ResizeObserver(() => setTrayH(el.offsetHeight)); trayRo.current.observe(el); } }, []);

  useLayoutEffect(() => {
    if (!pinned || hidden) return;
    const root = document.documentElement;
    const prop = bottomPin ? "--dock-bottom" : "--dock-side";
    root.style.setProperty(prop, bottomPin ? "min(52dvh, 480px)" : PIN_WIDTH + "px");
    if (bottomPin) root.style.setProperty("--dock-keyboard", kb + "px");
    return () => {
      root.style.removeProperty(prop);
      if (bottomPin) root.style.removeProperty("--dock-keyboard");
    };
  }, [pinned, bottomPin, hidden, kb]);
  if (!container || !box) return null;
  const baseInset = narrow ? bottom.narrow : bottom.wide;
  const floatInset = sheet && !selectionInset ? 8 : baseInset + selectionInset;
  const viewportH = box.height - floatInset;
  const maxThreadH = Math.max(240, viewportH - 132);
  const defaultThreadH = Math.max(220, Math.min(box.height * 0.68, 680, maxThreadH) - 64);
  const threadH = customThreadH !== null && !pinned && !sheet ? Math.max(120, Math.min(maxThreadH, customThreadH)) : defaultThreadH;

  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pinned || sheet) return;
    e.stopPropagation();
    e.preventDefault();
    resizeDrag.current = { id: e.pointerId, startY: e.clientY, startH: panelTall ? threadH : 72, lastY: e.clientY, lastT: performance.now(), vy: 0, expanded: panelTall };
    setResizing(true);
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  };
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = resizeDrag.current;
    if (!d || d.id !== e.pointerId) return;
    const now = performance.now(), dt = Math.max(1, now - d.lastT);
    d.vy = (e.clientY - d.lastY) / dt;
    d.lastY = e.clientY;
    d.lastT = now;
    const nextH = Math.max(72, Math.min(maxThreadH, d.startH + (d.startY - e.clientY)));
    if (!d.expanded && nextH > 120) {
      d.expanded = true;
      loop.setOpen(false);
      apply(dispatch({ type: "expand" }));
    }
    setCustomThreadH(nextH);
    slotHeight.jump(Math.max(0, nextH - trayH));
  };
  const onResizeEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = resizeDrag.current;
    if (!d || d.id !== e.pointerId) return;
    resizeDrag.current = null;
    setResizing(false);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    const finalH = d.startH + (d.startY - e.clientY);
    const pulledDown = e.clientY - d.startY;
    if (e.type === "pointerup" && (finalH < 120 || (d.vy > 0.55 && pulledDown > 40))) {
      setCustomThreadH(null);
      collapse("collapse");
      return;
    }
    if (d.expanded) setCustomThreadH(Math.max(180, Math.min(maxThreadH, finalH)));
  };

  const onResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (pinned || sheet) return;
    const collapseFromHandle = () => {
      setCustomThreadH(null);
      const nextFocus = dispatch({ type: "collapse" });
      if (librarySearch || busy) apply(nextFocus);
    };
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!panelTall) {
        loop.setOpen(false);
        const targetH = Math.max(180, Math.min(maxThreadH, defaultThreadH));
        setCustomThreadH(targetH);
        slotHeight.jump(Math.max(0, targetH - trayH));
        dispatch({ type: "expand" });
      } else {
        const nextH = Math.min(maxThreadH, threadH + 48);
        setCustomThreadH(nextH);
        slotHeight.jump(Math.max(0, nextH - trayH));
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!panelTall) return;
      const nextH = threadH - 48;
      if (nextH < 120) collapseFromHandle();
      else {
        setCustomThreadH(nextH);
        slotHeight.jump(Math.max(0, nextH - trayH));
      }
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      loop.setOpen(false);
      setCustomThreadH(maxThreadH);
      slotHeight.jump(Math.max(0, maxThreadH - trayH));
      if (!panelTall) dispatch({ type: "expand" });
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      if (panelTall) collapseFromHandle();
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (panelTall) collapseFromHandle();
      else {
        loop.setOpen(false);
        setCustomThreadH(null);
        dispatch({ type: "expand" });
      }
    }
  };

  const composerTools: ComposerTool[] = !composingLoop ? [
    ...(annotations ? [{
      id: "annotate",
      testId: "agent-annotate-tool",
      label: "Comment on canvas",
      shortLabel: "Comment",
      icon: MessageSquarePlus,
      onSelect: () => {
        if (imageOpen) closeImage();
        if (point?.armed) point.clear();
        if (!pinned && state.view === "thread") dispatch({ type: "collapse" });
        annotations.arm();
        anchorRef?.current?.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true });
      },
    }] : []),
    ...(make ? [{
      id: "image",
      testId: "agent-image-toggle",
      label: "Make an image",
      shortLabel: "Image",
      icon: ImagePlus,
      expanded: imageOpen,
      onSelect: () => { loop.setOpen(false); imageOpen ? closeImage() : setImageOpen(true); },
    }] : []),
    ...(loopCanvas && !loop.open ? [{
      id: "loop",
      testId: "agent-loop-toggle",
      label: "Design loop",
      shortLabel: "Loop",
      icon: Repeat2,
      disabled: busy || waiting,
      onSelect: () => { if (imageOpen) closeImage(); if (point?.armed) point.clear(); loop.setOpen(true); apply("composer"); },
    }] : []),
  ] : [];
  const morphedImage = !!make && imageOpen && pillKind === "composer";
  const searching = librarySearch && !open;
  // A floating chat clears the measured bar. A bottom pin reserves its own height in dock.css.
  const stackBottom = pinned ? 8 : searching || selectionInset
    ? `calc(var(--library-bottom) + ${selectionInset + kb}px)` : floatInset + kb;
  const Input = librarySearch ? SearchBar : Composer;
  const mode: SearchMode = {
    agent: agentEnabled, chat: open, hidden,
    openSearch: () => { dispatch({ type: "collapse" }); dispatch({ type: "close" }); },
    ask: (text, file) => {
      if (!agentEnabled || busy) return;
      if (!ctl.draft) ctl.setDraft(text);
      ctl.setView("thread");
      dispatch({ type: "openThread" });
      apply("composer");
      if (file) {
        pendingAsk.current = { file, text, draft: ctl.draft || text, target: sendTarget(scope) };
        pictures.add([file]);
      } else if (text.trim() && !pictures.entries.length) send(text);
    },
  };
  const pinAt = (where: "side" | "bottom") => {
    if (scope.type === "library" && !narrow) rememberPin(where);
    setEdge(where);
    apply(dispatch({ type: "pin" }));
  };
  const pinBottom = pinned ? bottomPin : narrow;
  const pillW = searching ? undefined : panelShown ? "100%" : pillKind === "capsule" ? (narrow ? "calc(100% - 24px)" : 440) : "auto";
  const pillH = pillKind === "composer" ? undefined : 54;
  const swap = swapMotion(reduced), pv = sheet ? sheetMotion(reduced) : panelMotion(reduced, fadeIn ? "key" : state.via);
  const panelVariants = { initial: pv.initial || {}, animate: { ...pv.animate, transition: pv.transition }, exit: (instant: boolean) => (instant ? { opacity: 0, transition: { duration: 0 } } : { ...pv.exit, transition: pv.exitTransition }) };
  const scrimOn = !narrow && !pinned && (view === "focus" || view === "thread") && !hidden, layoutKey = [pinned, sheet, edge].join(":"), fill = pinned || sheet;
  const slot = slotMotion(reduced, narrow ? 56 : 44, fill ? "auto" : Math.max(0, threadH - trayH)), unpinHeight = pinMoved && !fill ? (slot.animate.height as number) : null;
  if (unpinHeight !== null && slotHeight.get() !== unpinHeight) slotHeight.jump(unpinHeight);
  const scrollTray = loop.open;

  return createPortal(
    <MotionConfig reducedMotion="user">
      <aside ref={asideRef} role={trap ? "dialog" : "complementary"} aria-modal={trap ? true : undefined} aria-label={searching ? "Library search" : "Agent chat"} data-testid={open ? "agent-dock" : undefined} data-dock-view={view} data-thread={session.thread} data-pinned={pinned || undefined} data-dock-edge={pinned && !hidden ? edge : undefined} data-dock-scope={scope.type} data-dock-reserve={pinned && !hidden ? bottomPin ? "bottom" : "side" : undefined} data-hotkey-boundary="" tabIndex={-1}
        onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key !== "Tab") e.stopPropagation(); }}
        style={{ position: "fixed", top: bottomPin ? "auto" : box.top, bottom: bottomPin ? kb : undefined, height: bottomPin ? "var(--dock-bottom)" : box.height, left: sidePin ? box.left + box.width - PIN_WIDTH : box.left, width: sidePin ? PIN_WIDTH : box.width, zIndex: 60, pointerEvents: "none", visibility: hostSheetOpen ? "hidden" : undefined }}
        className={cn("outline-none data-[gallery=hidden]:invisible", sidePin
          ? "data-[gallery=beside]:left-[calc(100vw-36rem-400px)]!"
          : "data-[gallery=beside]:left-0! data-[gallery=beside]:w-[calc(100vw-36rem)]! data-[gallery=beside]:[&_[data-testid=agent-dock-stack]]:left-0!",
          sheet && anchorRef && "overflow-clip")}>
        <AnimatePresence>{scrimOn ? <Scrim key="scrim" origin={box} transition={scrimTransition(reduced)} /> : null}</AnimatePresence>
        <motion.div className="pointer-events-none absolute inset-0" animate={hidden ? (reduced ? { opacity: 0 } : { opacity: 0, y: 16 }) : reduced ? { opacity: 1 } : { opacity: 1, y: 0 }} transition={reduced ? REDUCED : { duration: 0.16, ease: [0.23, 1, 0.32, 1] }} inert={hidden || undefined}>
          <motion.div data-testid="agent-dock-stack" layout={reduced ? false : "position"} layoutDependency={layoutKey} transition={panelLayout}
            style={{ bottom: stackBottom,
              maxHeight: panelShown && !pinned ? Math.max(120, viewportH - kb - 8) : undefined,
              left: pinned || narrow ? 0 : Math.max(0, Math.min(insetLeft, box.width - 536)), y: sheet ? drag.y : 0,
              width: panelShown ? sidePin ? PIN_WIDTH - 16 : bottomPin ? "min(680px, 100% - 16px)" : "min(520px, 100% - 16px)" : undefined }}
            className={cn("absolute inset-x-0 mx-auto flex flex-col-reverse items-center", pinned && "top-float", panelShown && "ui-dock pointer-events-auto gap-float pb-panel")}>
            <div className={cn("relative flex w-full shrink-0 justify-center", searching && GRID_GUTTER, panelShown && "px-panel")}>
              {confirm && <div data-testid="agent-confirm-slot" style={pillW === "auto" ? undefined : { width: pillW }} className="pointer-events-auto absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2 [&>[data-testid=estimate-confirm]]:w-full">{confirm}</div>}
              <motion.div layout={!reduced && !searching} layoutDependency={pillPinMove ? layoutKey : undefined} transition={pillPinMove ? growLayout(reduced) : shellLayout(reduced)} onLayoutAnimationComplete={() => { setPillPinMove(false); ping(); }}
                data-testid="agent-pill" data-kind={pillKind} onPointerEnter={() => view === "done" && setHold(true)} onPointerLeave={() => setHold(false)} onFocus={() => view === "done" && setHold(true)} onBlur={() => setHold(false)}
                style={{ width: pillW, height: pillH, minWidth: pillKind === "working" ? 240 : undefined, maxWidth: pillKind === "working" || pillKind === "done" ? (narrow ? "calc(100% - 24px)" : 460) : undefined }}
                className={cn("pointer-events-auto relative flex min-h-[52px] items-center text-white has-[[data-pill-ring]:focus-visible]:ring-2 has-[[data-pill-ring]:focus-visible]:ring-white/35", "glass-pill", searching && "border-0 max-sm:w-full!")}>
                {pillKind !== "composer" && <motion.span layout={reduced ? false : "position"} className="grid size-9 shrink-0 place-items-center self-center pl-2"><MatrixMark pattern={pattern} reduced={reduced} /></motion.span>}
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.div key={morphedImage ? "image" : pillKind} layout={reduced ? false : "position"} initial={swap.initial} animate={swap.animate} exit={{ ...swap.exit, transition: swap.exitTransition }} transition={swap.transition} className="flex h-full min-w-0 flex-1 items-center">
                    <LeavingSnapshot>
                      {pillKind === "capsule" ? <>
                        <Button variant="quiet" ref={toggleRef} type="button" data-testid="agent-dock-toggle" aria-label="Open agent chat" aria-expanded={false} data-pill-ring onClick={() => { setInstantExit(false); apply(dispatch({ type: "open", via: "pointer", thread: hasThread() })); }} className="absolute inset-0 w-full rounded-control bg-transparent! outline-none" />
                        <span className="pointer-events-none min-w-0 flex-1 truncate pl-1 text-sm text-gray-400">{text.trim() ? text : annotations?.notes.length ? `${annotations.notes.length} ${annotations.notes.length === 1 ? "note" : "notes"} ready to send` : pictures.entries.length ? `${pictures.entries.length} attached` : placeholder}</span>
                        {annotations && annotations.notes.length > 0 && (
                          <Button
                            size="sm"
                            variant="primary"
                            icon={Send}
                            type="button"
                            data-testid="agent-annotations-pill-send"
                            onClick={(e) => {
                              e.stopPropagation();
                              annotations.requestSubmit();
                            }}
                            className="relative z-10 mr-1 shrink-0"
                          >
                            Send {annotations.notes.length}
                          </Button>
                        )}
                        {annotations && (
                          <IconButton
                            icon={MessageSquarePlus}
                            size="sm"
                            type="button"
                            data-testid="agent-annotate-pill"
                            label={annotations.armed ? "Stop commenting on canvas" : "Comment on canvas"}
                            shortcut="C"
                            pressed={annotations.armed}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (point?.armed) point.clear();
                              annotations.toggle();
                            }}
                            className="relative z-10 mr-1 shrink-0"
                          />
                        )}
                        {countLabel && <span aria-live="polite" className="pointer-events-none mr-1.5 max-w-[55%] shrink-0 truncate rounded-control bg-raised px-2 py-1 text-xs tabular-nums text-gray-300">{countLabel}</span>}
                        {kbd && !narrow ? <kbd className="pointer-events-none mr-3 grid h-7 min-w-7 shrink-0 place-items-center rounded-row border border-gray-700 bg-gray-800 px-1.5 font-sans text-xs font-medium text-gray-300">{kbd}</kbd> : <span className="w-3" />}
                      </> : pillKind === "working" ? <WorkingPill stopping={loop.stopping} activity={activity} reduced={reduced} narrow={narrow} onOpen={() => apply(dispatch({ type: "openThread" }))} onStop={choice.full ? undefined : stop} />
                        : pillKind === "done" ? <DonePill caption={loop.open ? loop.label : freshChat ? "New chat" : undefined} outcome={outcome} placed={ended.placed} narrow={narrow} showsPlaced={outcome === "done" && !!onViewPlaced && ended.placedIds.length > 0} onView={() => { if (outcome === "done" && onViewPlaced && ended.placedIds.length) { onViewPlaced(ended.placedIds); dispatch({ type: "doneTimeout" }); apply("capsule"); } else apply(dispatch({ type: "openThread" })); }} />
                        : morphedImage && make ? <ImageForm make={make} autoFocus inputRef={inputRef} onBack={() => { closeImage(); apply("composer"); }} />
                        : <Input mode={mode} model={!composingLoop && <ModelPicker scope={scope} ctl={ctl} />} pictures={composingLoop ? undefined : pictures} tools={composerTools} canSendEmpty={!composingLoop && !!annotations?.notes.length} value={ctl.draft} setValue={ctl.setDraft} loop={composingLoop} stopping={loop.stopping} busy={composingLoop ? loop.busy : showStop || waiting} sending={waiting || (showStop && pendingTurn?.role === "assistant" && !pendingTurn.model)} blocked={composingLoop ? busy || !loop.valid : !!blocked || sendDisabled} placeholder={loop.busy ? "Design loop in progress…" : composingLoop ? "Describe the site to build…" : annotations?.notes.length ? "Add a note, or send queued…" : pinned || narrow ? "Ask the agent" : placeholder} inputRef={inputRef} reduced={reduced} onStop={stop} onSend={() => { if (composingLoop) return void loop.start(text, () => ctl.setDraft((d) => (d === text ? "" : d))); loop.setOpen(false); send(text, false, true); }} onEmptyBackspace={() => { const lastStub = visible.at(-1); if (!composingLoop && lastStub) exclude(lastStub.id); }} onRecall={() => {
                          if (composingLoop || pictures.entries.length) return;
                          const last = session.turns.findLast(t => t.role === "user");
                          if (last?.role === "user" && last.files) pictures.add(last.files);
                          if (ctl.lastSent) ctl.setDraft(ctl.lastSent);
                        }} />}
                    </LeavingSnapshot>
                  </motion.div>
                </AnimatePresence>
              </motion.div>
            </div>
            <AnimatePresence custom={instantExit} onExitComplete={() => { setInstantExit(false); ping(); }}>
              {panelShown && (
                <motion.div key={`panel-${dragGen}`} custom={instantExit} variants={panelVariants} initial="initial" animate="animate" exit="exit" onAnimationComplete={(def) => { if (def === "animate") setFadeIn(false); ping(); }} data-sheet={sheet || undefined} style={{ originX: 0.5, originY: 1 }} className={cn("pointer-events-auto flex min-h-0 w-full flex-col", pinned && "flex-1")}>
                  <motion.div layout={!reduced && !resizing} layoutDependency={layoutKey} transition={panelLayout} onLayoutAnimationComplete={ping} data-testid="agent-panel"
                    style={{ height: pinned ? "100%" : sheet ? `min(max(52dvh, min(calc(85dvh - 100px), ${viewportH - kb - 120}px)), ${viewportH - kb - 120}px)` : undefined }}
                    className="flex min-h-0 flex-col overflow-clip rounded-t-panel">
                    <InertWhileLeaving>
                      {!pinned && !sheet && (
                        <div
                          role="separator"
                          tabIndex={0}
                          aria-orientation="horizontal"
                          aria-label="Resize or collapse chat"
                          aria-valuenow={panelTall ? Math.round(threadH) : 0}
                          aria-valuemin={0}
                          aria-valuemax={Math.round(maxThreadH)}
                          aria-valuetext={panelTall ? `Expanded, ${Math.round(threadH)} pixels tall` : "Collapsed"}
                          data-testid="agent-resize-handle"
                          onPointerDown={onResizeStart}
                          onPointerMove={onResizeMove}
                          onPointerUp={onResizeEnd}
                          onPointerCancel={onResizeEnd}
                          onLostPointerCapture={onResizeEnd}
                          onKeyDown={onResizeKeyDown}
                          className="group flex h-4 w-full shrink-0 cursor-ns-resize touch-none items-center justify-center rounded-t-panel select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                        >
                          <span aria-hidden className={cn("h-1 w-10 rounded-control bg-gray-600/75 transition-all duration-over group-hover:w-12 group-hover:bg-gray-300 group-focus-visible:w-12 group-focus-visible:bg-white", resizing && "w-14 bg-white")} />
                        </div>
                      )}
                      <AnimatePresence initial={false}>
                        {panelTall && (
                          <motion.div key="slot" data-testid="agent-slot" layout={!reduced && !resizing} layoutDependency={layoutKey} transition={resizing ? { duration: 0 } : panelLayout} initial={slot.initial} animate={{ ...slot.animate, transition: fill || pinMoved || resizing ? { duration: 0 } : slot.transition }} exit={{ ...slot.exit, transition: slot.exitTransition }} style={{ height: slotHeight }} className={cn("flex min-h-0 flex-col overflow-clip", fill && "flex-1")}>
                            <SlotHeightNow height={unpinHeight} />
                            <motion.div layout={reduced ? false : "position"} layoutDependency={layoutKey} transition={panelLayout} {...(sheet ? drag.handlers : {})} className={cn("shrink-0", sheet && "touch-none select-none")}>
                              {sheet && <div aria-hidden className="mx-auto mt-2 mb-1 h-1 w-9 rounded-control bg-gray-700" />}
                              <ThreadHeader scope={scope} title={title} ctl={ctl} onNew={newChat} follow={{ on: followOn, toggle: toggleFollowAgent }} autonomy={autonomy} pin={canPin ? {
                                pinned, bottom: pinBottom,
                                toggle: () => {
                                  if (!pinned) return pinAt(pinBottom ? "bottom" : "side");
                                  if (scope.type === "library" && !narrow) rememberPin(null);
                                  apply(dispatch({ type: "unpin" }));
                                },
                                switchEdge: narrow ? undefined : () => pinAt(pinBottom ? "side" : "bottom"),
                              } : undefined} onCollapse={() => collapse("collapse")} />
                            </motion.div>
                            <Collection.Provider value={collection}><PageSender.Provider value={scope.type === "canvas" ? { busy: busy || waiting || !!blocked || sendDisabled, turns: session.turns, put: putInPage } : null}><ThreadBody scope={scope} ctl={threadCtl} suggestions={suggestions} onSend={send} reduced={reduced} /></PageSender.Provider>{ctl.view === "thread" && <CollectionBar key={collection.key} title={canvasTitle || "New canvas"} />}</Collection.Provider>
                          </motion.div>
                        )}
                      </AnimatePresence>
                      <motion.div ref={trayRef} layout={!reduced} layoutDependency={layoutKey} transition={panelLayout} data-testid="agent-tray" style={scrollTray ? { maxHeight: bottomPin ? "22dvh" : Math.max(120, box.height - kb - 240) } : undefined} className={cn("flex shrink-0 flex-col gap-stack px-panel py-1 empty:hidden", scrollTray && "overflow-y-auto overscroll-contain")}>
                        {loop.open && <DesignLoop loop={loop} focusComposer={() => apply("composer")} jump={(id) => { if (!props.loopTargetExists?.(id)) return false; onViewPlaced?.([id]); apply(dispatch({ type: "close" })); return true; }} />}
                        {!composingLoop && <>
                          {(visible.length > 0 || contextLine) && <div className="flex min-w-0 items-center gap-2"><Stubs stubs={visible} onExclude={exclude} reduced={reduced} />{contextLine}</div>}
                          {blocked === "failed" ? (
                            <div role="alert" className="flex min-w-0 items-center gap-2 px-1 text-sm leading-[18px] text-destructive" data-testid="agent-thread-failed">
                              <span className="min-w-0 flex-1">{session.threadsNote ?? "Chat history could not be loaded."} Send waits until it loads.</span>
                              <Button variant="quiet" size="sm" type="button" data-testid="agent-thread-retry" onClick={() => void ctl.retry()}>Retry</Button>
                              <Button variant="quiet" size="sm" type="button" data-testid="agent-thread-new" onClick={newChat}>New chat</Button>
                            </div>
                          ) : blocked ? <p role="status" className="px-1 text-sm leading-[18px] text-gray-400" data-testid="agent-thread-pending">{PENDING_LINE[blocked]}</p> : null}
                          {threadLine && <div className="flex min-w-0 items-center gap-2 px-1 text-sm leading-[18px]" data-testid="agent-thread-line"><p className="min-w-0 flex-1 truncate text-gray-400"><span className="text-gray-200">{ctl.threadTitle}</span>{threadLine.last && <span> · {threadLine.last}</span>}</p><Button variant="quiet" size="sm" type="button" data-testid="agent-show-thread" onClick={() => { loop.setOpen(false); apply(dispatch({ type: "expand" })); }}>Show thread</Button></div>}
                          {scope.type === "canvas" && lastTurn && continueOffered(session, lastTurn) && <p className="px-1 text-xs text-gray-300">{continueHere ? "Continue keeps the same text and style limits on this frame." : "Continue will use all tools."}</p>}
                          <FrameRequests session={session} choice={choice} open={(row) => { loop.setOpen(false); if (row.conversationId !== session.conversationId && openFrameRun(scope, row)) { point?.clear(); choice.clear(); setNotice(null); if (row.conversationId) switchDraft(session.conversationId, row.conversationId); } ctl.setView("thread"); apply(dispatch({ type: "openThread" })); }} />
                          {notice && <p role="status" className="px-1 text-sm leading-[18px] text-foreground" data-testid="agent-send-notice">{notice}</p>}
                          {annotations && annotations.notes.length > 0 && (
                            <AnnotationQueue
                              annotations={annotations}
                              busy={busy || waiting || !!blocked}
                              onAddMore={() => {
                                if (point?.armed) point.clear();
                                if (!pinned && state.view === "thread") dispatch({ type: "collapse" });
                                annotations.arm();
                              }}
                              onSubmit={submitAnnotations}
                            />
                          )}
                          {(point || annotations || !panelTall) && <div className="flex min-w-0 items-center gap-0.5 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11 pointer-coarse:[&_select]:min-h-11">
                            {annotations && (
                              <Tooltip label={annotations.armed ? "Stop commenting on canvas" : "Click or drag any area on the canvas to log notes (C)"}>
                                <Button
                                  variant="quiet"
                                  size="sm"
                                  type="button"
                                  data-testid="agent-annotate"
                                  aria-pressed={annotations.armed}
                                  onClick={() => {
                                    setNotice(null);
                                    if (annotations.armed) return annotations.disarm();
                                    if (point?.armed) point.clear();
                                    if (!pinned && state.view === "thread") dispatch({ type: "collapse" });
                                    annotations.arm();
                                    anchorRef?.current?.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true });
                                  }}
                                  className={cn("flex h-8 min-w-0 items-center gap-1.5 rounded-control px-2.5 text-xs hover:bg-gray-700 hover:text-white focus-visible:outline-2 focus-visible:outline-white/30 max-sm:h-11", annotations.armed ? "bg-gray-800 text-white" : "text-gray-300")}
                                >
                                  <MessageSquarePlus aria-hidden className="size-4" />
                                  <span>{annotations.armed ? "Commenting" : annotations.notes.length ? `Notes (${annotations.notes.length})` : "Comment"}</span>
                                </Button>
                              </Tooltip>
                            )}
                            <span className="flex-1" />
                            {point && (
                              <Tooltip label={point.mark ? "Remove mark" : "Click for a point or drag for a box. Escape cancels."}><Button variant="quiet" size="sm" type="button" data-testid={point.mark ? "agent-point-chip" : "agent-point"} aria-pressed={point.mark ? undefined : point.armed} aria-label={point.mark ? `Remove ${point.mark.kind === "box" ? "box" : "point"} at ${markLabel(point.mark)}` : point.armed ? "Cancel Point" : "Point"}
                                onClick={() => { setNotice(null); if (point.armed || point.mark) return point.clear(); if (annotations?.armed) annotations.disarm(); if (!pinned && state.view === "thread") dispatch({ type: "collapse" }); point.arm(); anchorRef?.current?.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true }); }}
                                className={cn("flex h-8 min-w-0 items-center gap-1.5 rounded-control px-2.5 text-xs tabular-nums hover:bg-gray-700 hover:text-white focus-visible:outline-2 focus-visible:outline-white/30 max-sm:h-11", point.armed || point.mark ? "bg-gray-800 text-white" : "text-gray-300")}>
                                <Crosshair aria-hidden className="size-4" />{point.mark?.kind === "box" && narrow ? <span className="leading-4">{point.mark.x}, {point.mark.y}<br />{point.mark.w} × {point.mark.h}</span> : point.mark ? markLabel(point.mark) : point.armed ? "Tap or drag" : "Point"}{(point.armed || point.mark) && <X aria-hidden className="size-3.5" />}
                              </Button></Tooltip>
                            )}
                            {!panelTall && <IconButton icon={Maximize2} type="button" data-testid="agent-expand" label="Show the thread" onClick={(e) => { loop.setOpen(false); expandedFromButton.current = document.activeElement === e.currentTarget; apply(dispatch({ type: "expand" })); }} />}
                          </div>}
                        </>}
                      </motion.div>
                    </InertWhileLeaving>
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>
            {searching && (view === "working" || view === "done") && <div className="glass pointer-events-auto mb-float flex rounded-control px-stack">
              {view === "working" ? <WorkingPill activity={activity} reduced={reduced} narrow={narrow} onOpen={() => apply(dispatch({ type: "openThread" }))} onStop={stop} />
                : <DonePill outcome={outcome} placed={ended.placed} narrow={narrow} onView={() => apply(dispatch({ type: "openThread" }))} />}
            </div>}
            {status && <div className="pointer-events-auto flex justify-center">{status}</div>}
          </motion.div>
        </motion.div>
        <p className="sr-only" aria-live="polite" data-testid="agent-announce">{lastTurn && lastTurn.id === liveTurn.current ? announcement(lastTurn) : ""}</p>
      </aside>
    </MotionConfig>,
    container,
  );
}

function SlotHeightNow({ height }: { height: number | null }) { const ref = useRef<HTMLSpanElement>(null); useLayoutEffect(() => { const slot = ref.current?.parentElement; if (slot && height !== null) slot.style.height = `${height}px`; }, [height]); return <span ref={ref} hidden />; }
function InertWhileLeaving({ children }: { children: ReactNode }) { return <div inert={!useIsPresent() || undefined} className="contents">{children}</div>; }
function picture(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement, live = root.querySelectorAll<HTMLElement>("*");
  copy.querySelectorAll<HTMLElement>("*").forEach((el, i) => {
    for (const a of ID_ATTRS) el.removeAttribute(a);
    if (!/^(BUTTON|TEXTAREA|INPUT|SELECT|A)$/.test(el.tagName)) return;
    const box = el.ownerDocument.createElement(el.tagName === "TEXTAREA" ? "div" : "span");
    box.className = el.className; if (el.getAttribute("style")) box.setAttribute("style", el.getAttribute("style")!);
    const src = live[i];
    if (src instanceof HTMLTextAreaElement || src instanceof HTMLInputElement) box.textContent = src.value || src.placeholder; else box.append(...el.childNodes);
    el.replaceWith(box);
  });
  return copy.innerHTML;
}
function LeavingSnapshot({ children }: { children: ReactNode }) {
  const present = useIsPresent(), ref = useRef<HTMLDivElement>(null), html = useRef("");
  useLayoutEffect(() => { if (present && ref.current) html.current = picture(ref.current); });
  return present ? <div ref={ref} className="contents">{children}</div> : <div aria-hidden inert className="contents" dangerouslySetInnerHTML={{ __html: html.current }} />;
}

function AnnotationQueue({ annotations, busy, onAddMore, onSubmit }: {
  annotations: AnnotationsControl;
  busy: boolean;
  onAddMore: () => void;
  onSubmit: () => void;
}) {
  return (
    <div data-testid="agent-annotations-queue" className="flex flex-col gap-1.5 rounded-card bg-raised/90 p-2 inner-rim">
      <div className="flex items-center gap-1.5 px-1">
        <span className="text-xs font-medium text-white tabular-nums">
          {annotations.notes.length} {annotations.notes.length === 1 ? "canvas note" : "canvas notes"}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">
          · {annotations.notes.length}/{annotations.max}
        </span>
        <span className="flex-1" />
        {annotations.notes.length < annotations.max && (
          <Button size="sm" variant="quiet" icon={Plus} type="button" data-testid="agent-annotations-add" onClick={onAddMore}>
            Add
          </Button>
        )}
        <Button size="sm" variant="quiet" type="button" data-testid="agent-annotations-clear" onClick={annotations.clearAll}>
          Clear
        </Button>
        <Button size="sm" variant="primary" icon={Send} type="button" disabled={busy} data-testid="agent-annotations-send" onClick={onSubmit}>
          Send {annotations.notes.length}
        </Button>
      </div>
      <ul className="flex max-h-36 flex-col gap-1 overflow-y-auto overscroll-contain">
        {annotations.notes.map((item, idx) => (
          <li
            key={item.id}
            data-testid={`agent-annotation-item-${idx + 1}`}
            onPointerEnter={() => annotations.setHovered(item.id)}
            onPointerLeave={() => annotations.setHovered(null)}
            className={cn(
              "flex items-center gap-1.5 rounded-row px-1.5 py-1 text-xs transition-colors duration-over",
              annotations.hoveredId === item.id ? "bg-gray-800/90" : "bg-page/50",
            )}
          >
            <Button
              type="button"
              variant="quiet"
              size="sm"
              onClick={() => annotations.edit(item.id)}
              className="h-auto min-h-7 min-w-0 flex-1 justify-start gap-2 px-1 py-0.5 text-left"
            >
              <span className="grid size-5 shrink-0 place-items-center rounded-control bg-paper text-xs font-semibold text-black tabular-nums">
                {idx + 1}
              </span>
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium text-white">{item.note}</span>
                <span className="text-muted-foreground"> · {item.targetLabel}</span>
              </span>
            </Button>
            <IconButton
              icon={X}
              size="sm"
              type="button"
              data-testid={`agent-annotation-remove-${idx + 1}`}
              label={`Remove note ${idx + 1}`}
              onClick={() => annotations.remove(item.id)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stubs({ stubs, onExclude, reduced }: { stubs: readonly Stub[]; onExclude: (id: string) => void; reduced: boolean }) {
  if (!stubs.length) return null;
  const shown = stubs.slice(0, 3), more = stubs.length - shown.length;
  return (
    <ul data-testid="agent-stubs" className="relative flex min-w-0 items-center gap-1.5 overflow-hidden" aria-label="Context for this message">
      <AnimatePresence initial={false}>
        {shown.map((s, i) => {
          const src = coverSrc(s.cover);
          return (
            <motion.li key={s.id} layout={reduced ? false : "position"} {...motionProps(stubMotion(reduced, i))} style={{ originX: 0 }} className="flex min-h-8 max-w-40 shrink-0 items-center gap-1.5 rounded-control bg-gray-800 pr-0.5 pl-1 text-xs text-gray-300 pointer-coarse:min-h-11">
              {src ? <PreviewImg src={src} sizes="20px" fallbackWidth={160} alt="" className="size-5 shrink-0 rounded-row object-cover" /> : <span aria-hidden className="size-5 shrink-0 rounded-row bg-gray-700" />}
              <span className="min-w-0 truncate" data-testid="agent-stub">{s.label}</span>
              <IconButton icon={X} type="button" data-testid="agent-stub-remove" label={`Leave ${s.label} out of this message`} onClick={() => onExclude(s.id)} />
            </motion.li>
          );
        })}
      </AnimatePresence>
      {more > 0 && <li data-testid="agent-stub-more" className="relative shrink-0 pl-3 text-xs tabular-nums text-gray-400"><span aria-hidden className="pointer-events-none absolute inset-y-0 -left-6 w-6 bg-gradient-to-r from-transparent to-gray-950" />+{more}</li>}
    </ul>
  );
}

function useFrameChoice(session: ChatSession, frame: FrameChoice | undefined, drafting: boolean, notice: (line: string | null) => void) {
  const [choice, set] = useState<{ id: string; second: boolean; newThread: boolean } | null>(null);
  const active = session.frames.filter((r) => r.live), pending = active.find((r) => !r.conversationId), selected = active.find((r) => r.frame.id === frame?.id);
  const second = !!frame && active.length === 1 && !pending && !selected, visible = !!frame && (!session.busy || second || (!!pending && selected === pending));
  const on = !!frame && choice?.id === frame.id, newThread = second ? !session.conversationId || active.some((r) => r.conversationId === session.conversationId) : on && choice.newThread;
  const live = useRef(frame), wasDrafting = useRef(drafting); live.current = frame;
  useEffect(() => {
    const emptied = wasDrafting.current && !drafting; wasDrafting.current = drafting;
    if (choice && choice.id !== frame?.id) { set(null); notice("Parallel is off. Select one unlocked ad or motion frame and turn it on again."); }
    else if (choice?.second && !drafting && (!second || emptied)) set(null);
  }, [choice, frame?.id, second, drafting, notice]);
  const stop = selected ?? pending ?? frameToStop(active, session.conversationId);
  return { on, visible, second, stop, full: active.length === 2 && !stop, pending, newThread, check: () => (live.current?.id === frame?.id ? null : "The selected frame changed. Check your message and try again."), clear: () => set(null), toggle: () => { if (frame) { notice(null); set(on ? null : { id: frame.id, second, newThread }); } } };
}

function FrameRequests({ session, choice, open }: { session: ChatSession; choice: ReturnType<typeof useFrameChoice>; open: (row: FrameRun) => void }) {
  const description = useId();
  const statusOf = (r: FrameRun) => r.settling ? "Finishing up…" : r.live ? "Working" : (() => { const last = r.turns.at(-1); return last?.role !== "assistant" ? "Error" : last.cutOff ? "Limit" : last.status === "done" ? "Done" : last.status === "stopped" ? "Stopped" : "Error"; })();
  return (
    <>
      {!!session.frames.length && (
        <div className="max-h-32 overflow-y-auto">
          {session.frames.map((row) => {
            const shown = !!row.conversationId && row.conversationId === session.conversationId;
            return (
              <div key={row.conversationId ?? "pending"} className={cn("flex items-center gap-1 rounded-row", shown && "bg-gray-800/60")}>
                <Button variant="quiet" size="sm" type="button" onClick={() => open(row)} disabled={!row.conversationId || (session.busy && !session.frames.some((r) => r.live))} aria-label={"Open " + row.frame.name} aria-current={shown || undefined} className="min-w-0 flex-1 justify-start text-left">
                  {row.live && <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}<span className="truncate text-white">{row.frame.name}</span><span role="status" className="ml-auto shrink-0 text-gray-400">{statusOf(row)}</span>
                </Button>
                {row.live && <Button variant="quiet" size="sm" type="button" aria-label={"Stop " + row.frame.name} onClick={() => stopChat(session.scope, row)}><Square aria-hidden className="size-2.5 fill-current" />Stop</Button>}
              </div>
            );
          })}
        </div>
      )}
      {choice.full && <p role="status" className="px-1 text-xs text-gray-300">Two frames are working. Stop one above or wait for it to finish.</p>}
      {choice.visible && (
        <div className="flex items-center gap-2 px-1">
          <Button variant="quiet" size="sm" type="button" data-testid="agent-parallel" aria-pressed={choice.on} aria-describedby={description} disabled={!!choice.pending} onClick={choice.toggle} className="bg-gray-800 aria-pressed:bg-white aria-pressed:text-black"><Columns2 aria-hidden className="size-3.5" />Parallel {choice.on ? "on" : "off"}</Button>
          <p id={description} className="text-xs leading-4 text-gray-300">{choice.second && !choice.on ? "Turn Parallel on to send while the other frame is working." : "Change only text and style on this frame so another frame can take a request at the same time."}</p>
        </div>
      )}
    </>
  );
}
