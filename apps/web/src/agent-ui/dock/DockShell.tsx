"use client";
import { AGENT_MESSAGE_MAX, unscopedPath } from "@stash/schema";
/**
 * Dock v2 shell (owner: Agent-B; docs/research/design-companion/dock.md §3, §5, §7, §12). One persistent `aside`,
 * portalled to its own node under <body> (the canvas host's native wheel listener would otherwise pan the canvas
 * instead of scrolling the thread). It is laid over the anchor (the canvas area) with no transform, so the capsule
 * centre is the canvas centre and useChrome reads `chatWidth` 0 while the dock floats; pinned (S7) it is the 400px
 * right column, the one right slot. It carries `data-testid="agent-dock"` only while open (S1–S5, S7).
 *
 * Inside: the pill shell (capsule S0, composer S1–S5, working S6), which is never unmounted and keeps the one matrix
 * mark; the panel above it (tray in S1, header + thread + tray in S5), mounted in AnimatePresence so closes animate
 * back into the pill centre; at ≤640px the S5 panel is a bottom sheet welded to a full-width pill (dialog + trap).
 * Pointer and key events stop here; page hotkeys ignore keys pressed inside (data-hotkey-boundary). Esc follows the
 * ladder in useDockState; Mod+. stops a run exactly like Stop and never unpins.
 */
import { VIEW_ON_CANVAS_EVENT } from "@/genui/canvas/view-event";
import { Scrim } from "./Scrim";
import type { AgentContext, AgentScope, Conversation } from "@stash/schema";
import { markLabel } from "@/canvas/point-mark";
import type { PointControl } from "@/canvas/FramePoint";
import { Crosshair, Repeat2, ImagePlus, Maximize2, X } from "lucide-react";
import { AnimatePresence, motion, MotionConfig, useIsPresent, useMotionValue, useReducedMotion } from "motion/react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { useFocusTrap } from "@/library/focus-trap";
import { registerDraft } from "./canvas-draft";
import { onOpenAgentDock } from "@/library/hotkeys";
import { cn } from "@/lib/cn";
import { activityOf, announcement, continueOffered, ModelPicker, ThreadBody, ThreadHeader, useChatController } from "../ChatPanel";
import { Collection, useCollection } from "../thread/collection";
import { CollectionBar } from "../thread/CollectionBar";
import { useDockTrap } from "../Dock";
import { FrameRequests, useFrameChoice, type FrameChoice } from "./FrameRequests";
import { interruptedFrame, openFrameRun, getSession, resetSession, sendBlocked, sendTarget, startChat, stopChat, type SendTarget, type ThreadOpKind } from "../store";
import { registerDockThreadActions, type DockThreadActions } from "../thread-actions";
import { turnText } from "../thread";
import { userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { codePointLength, Composer, rowsOf } from "./Composer";
import { ImageForm, type MakeConfig } from "./ImageForm";
import { MatrixMark, type MarkPattern } from "./MatrixMark";
import { growLayout, panelMotion, pinLayout, REDUCED, scrimTransition, sheetMotion, shellLayout, slotMotion, swapMotion } from "./motion";
import { useSheetDrag } from "./Sheet";
import { Stubs, type Stub } from "./Stubs";
import { isOpen, useDockState, type DockView, type FocusTarget } from "./useDockState";
import { DesignLoop, useDesignLoop } from "./DesignLoop";
import { DonePill, WorkingPill } from "./WorkingPill";

export const PIN_WIDTH = 400;
export const NARROW = 640;
export const DONE_MS = 6000;

/** The tray line while a thread operation is pending (Send waits). */
const PENDING_LINE: Record<ThreadOpKind, string> = { restore: "Loading your last chat…", open: "Opening chat…", delete: "Deleting chat…", rename: "Renaming chat…" };

type SiteSelectionContext = NonNullable<AgentContext["siteSelection"]>;
/** The answer of a send check: send nothing and show the line, or send exactly `selection` once `confirm` answers null. */
export type SendCheck = { ok: false; line: string } | { ok: true; selection: SiteSelectionContext; confirm: () => string | null };

export interface DockShellProps {
  frame?: FrameChoice;
  point?: PointControl;
  scope: AgentScope;
  /** Header scope stub: "Canvas main", "Library". */
  title: string;
  /** Context at send time, minus the stubs excluded from this message. */
  getContext: (excluded: ReadonlySet<string>, checkedSiteSelection?: SiteSelectionContext | null) => AgentContext;
  /**
   * Runs before a send, before the draft is cleared (canvas: the site selection recheck). Null: send now, with no site
   * selection. A promise: a line keeps the draft, shows the line in the tray and sends nothing; ok sends exactly the
   * checked selection, once `confirm` (run after the wait) answers null.
   */
  checkSend?: () => null | Promise<SendCheck>;
  suggestions?: readonly string[];
  stubs?: readonly Stub[];
  /** The `agent-context` line in the tray. */
  contextLine?: ReactNode;
  /** The capsule's context stub ("3 selected"), count only. */
  countLabel?: string | null;
  placeholder: string;
  /** The element the dock centres on (the canvas area). Without it, the viewport. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Space a left rail takes inside the anchor: the floating (unpinned, wide) dock centres right of it. The phone
   *  test and the pinned column still use the whole anchor, so a rail never makes a wide window read as a phone. */
  insetLeft?: number;
  /** Capsule bottom offset at 1440 and at ≤640. */
  bottom: { wide: number; narrow: number };
  canPin?: boolean;
  /** Hide the capsule (the library selection bar shows): y +16 and fade. */
  hidden?: boolean;
  /** Hold Tab inside while this element is open (the item modal). */
  trapOver?: string;
  /** Canvas: the explicit image form, opened from the tray (its own field and Generate; never the chat text). */
  make?: MakeConfig;
  /** The textarea (both modes), for callers that refocus it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** EstimateConfirm, anchored above the pill. */
  confirm?: ReactNode;
  /** GenerationStatus, at the top of the bottom stack. */
  status?: ReactNode;
  /** The `A` kbd chip on the capsule (canvas, 1440). */
  kbd?: string | null;
  /** Bump to open (an Ask button elsewhere). */
  openRequest?: number;
  onOpenChange?: (open: boolean) => void;
  onPinnedChange?: (pinned: boolean) => void;
  /** Bump to unpin and close (the canvas Inspect toggle takes the right slot back; review BLOCK 3). */
  closeRequest?: number;
  /** Bump to open the dock with the image form, focus on its prompt (W2-3 recipe actions). */
  makeRequest?: number;
  /** Listen for the canvas `A` key seam (library/hotkeys onOpenAgentDock). */
  hotkey?: boolean;
  loopTargetExists?: (id: string) => boolean;
  /** Focus and highlight a loop result or a done capsule's placements on the canvas. */
  onViewPlaced?: (nodeIds: readonly string[]) => void;
}

const MATERIAL =
  "bg-[rgb(21_21_21/.86)] backdrop-blur-[24px] shadow-[0_0_0_1px_rgb(255_255_255/.07),inset_0_1px_0_rgb(255_255_255/.06),0_12px_40px_-12px_rgb(0_0_0/.7)] [@media(prefers-reduced-transparency:reduce)]:bg-gray-950 [@media(prefers-reduced-transparency:reduce)]:backdrop-blur-none";

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The widest floating part (the 520 composer) plus its margins: the rail inset never squeezes it below this. */
const FLOAT_MIN = 536;

/** The anchor's viewport box, kept live (resize of the anchor or the window). */
function useAnchorBox(anchorRef?: RefObject<HTMLElement | null>): Box | null {
  const [box, setBox] = useState<Box | null>(null);
  // The parent layer's ref attaches after child layout effects. Read it when
  // the portal mounts so resizing that layer also moves the floating chat.
  useEffect(() => {
    const el = anchorRef?.current ?? null;
    const read = () => {
      const r = el?.getBoundingClientRect();
      const next = {
        left: r && r.width ? r.left : 0,
        top: r && r.height ? r.top : 0,
        width: r && r.width ? r.width : window.innerWidth,
        height: r && r.height ? r.height : window.innerHeight,
      };
      setBox((b) => (b && b.left === next.left && b.top === next.top && b.width === next.width && b.height === next.height ? b : next));
    };
    read();
    const ro = typeof ResizeObserver === "undefined" || !el ? null : new ResizeObserver(read);
    if (el) ro?.observe(el);
    window.addEventListener("resize", read);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, [anchorRef]);
  return box;
}

/** CanvasHost hides the agent layer while a sheet is open (`data-sheet-open`); the portalled dock follows it. */
function useHostSheetOpen(anchorRef?: RefObject<HTMLElement | null>): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const host = anchorRef?.current?.parentElement;
    if (!host || typeof MutationObserver === "undefined") return;
    const read = () => setOpen(host.hasAttribute("data-sheet-open"));
    read();
    const mo = new MutationObserver(read);
    mo.observe(host, { attributes: true, attributeFilter: ["data-sheet-open"] });
    return () => mo.disconnect();
  }, [anchorRef]);
  return open;
}

export function DockShell(props: DockShellProps) {
  const {
    scope,
    title,
    getContext,
    checkSend,
    point,
    suggestions = [],
    stubs = [],
    contextLine,
    countLabel,
    placeholder,
    anchorRef,
    insetLeft = 0,
    bottom,
    canPin = false,
    hidden = false,
    trapOver,
    make,
    confirm,
    status,
    kbd,
    openRequest = 0,
    onOpenChange,
    onPinnedChange,
    closeRequest = 0,
    makeRequest = 0,
    hotkey = false,
    onViewPlaced,
  } = props;
  const reduced = !!useReducedMotion();
  const [state, dispatch, stateRef] = useDockState();
  const open = isOpen(state);
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  const ctl = useChatController(scope, everOpened || open);
  const { session } = ctl;
  const loopCanvas = props.loopTargetExists && scope.type === "canvas" ? scope.canvasId : undefined;
  const loop = useDesignLoop(loopCanvas, ctl.models);
  const busy = session.busy || loop.busy;
  // Once results arrive the composer returns to chat. Keep the jumps visible until the next send.
  const composingLoop = loop.open && (loop.busy || !loop.progress.seats.length);
  const collection = useCollection(session);
  const currentCollection = useRef(collection);
  currentCollection.current = collection;
  const request = session.turns.find(t => t.role === "user");
  const canvasTitle = request ? userMessageLine(request.text).trim().split(/\s+/).slice(0, 10).join(" ").slice(0, 200) : "";
  // W1-C: a dock opened on a session with turns lands on its thread (read at the moment of the open).
  const hasThread = useCallback(() => getSession(scope).turns.length > 0, [scope]);
  const [imageOpen, setImageOpen] = useState(false);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const [instantExit, setInstantExit] = useState(false);
  // After a 390 drag-dismiss the sheet leaves at once and the tray fades in at its rest position (§12 item 2).
  const [dragGen, setDragGen] = useState(0);
  const [fadeIn, setFadeIn] = useState(false);
  const [hold, setHold] = useState(false);

  const box = useAnchorBox(anchorRef);
  const narrow = (box?.width ?? 1024) < NARROW;
  const pinned = state.pinned && !narrow;
  const sheet = !loop.open && narrow && state.view === "thread" && !pinned;
  const kb = useKeyboardInset(narrow && open);
  const hostSheetOpen = useHostSheetOpen(anchorRef);

  const asideRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const expandedFromButton = useRef(false);
  const ownInput = useRef<HTMLTextAreaElement>(null);
  const inputRef = props.inputRef ?? ownInput;
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const el = document.createElement("div");
    el.dataset.agentDockRoot = "";
    document.body.appendChild(el);
    setContainer(el);
    return () => el.remove();
  }, []);

  // Focus moves after the commit, so the control of the new state exists (§12 item 9).
  // `left` counts commits: a target set inside an effect is read in that same flush, before its control renders.
  const pending = useRef<{ t: NonNullable<FocusTarget>; left: number } | null>(null);
  const [, bump] = useState(0);
  const apply = useCallback((t: FocusTarget, steal = true) => {
    if (!t) return;
    const at = document.activeElement;
    if (!steal && at && at !== document.body && !asideRef.current?.contains(at)) return;
    if (t === "blur") {
      if (at instanceof HTMLElement && asideRef.current?.contains(at)) at.blur();
      return;
    }
    pending.current = { t, left: 2 };
    bump((n) => n + 1);
  }, []);
  const collapse = useCallback((type: "collapse" | "esc") => {
    const next = dispatch({ type });
    apply(sheet && expandedFromButton.current && stateRef.current.view === "focus" ? "expand" : next);
    expandedFromButton.current = false;
  }, [apply, dispatch, sheet, stateRef]);

  const visible = stubs.filter((s) => !excluded.has(s.id));
  const exclude = (id: string) => setExcluded((s) => new Set([...s, id]));
  // A new selection is a new context: forget the exclusions when the stubs change.
  const stubSig = stubs.map((s) => s.id).join("|");
  useEffect(() => setExcluded(new Set()), [stubSig]);

  const { notice, setNotice } = ctl;
  const frame = scope.type === "canvas" ? props.frame : undefined;
  const drafts = useRef(new Map<string, string>());
  // A New chat draft is kept under "" (no conversation id is empty) and comes back on New chat.
  const NEW_CHAT = "";
  const switchDraft = (from: string | null, to: string) => {
    if (ctl.draft) drafts.current.set(from ?? NEW_CHAT, ctl.draft);
    ctl.setDraft(drafts.current.get(to) ?? "");
    drafts.current.delete(to);
  };
  const choice = useFrameChoice(session, frame, !!ctl.draft.trim(), setNotice);
  const showStop = session.busy && !choice.second && !choice.full;
  const sendDisabled = choice.full || (choice.second && !choice.on);
  const last = session.turns.at(-1);
  const continueHere = !!frame && interruptedFrame(last) === frame.id && !collection.picked.length;
  const wasArmed = useRef(false);
  useEffect(() => {
    if (wasArmed.current && !point?.armed) {
      setNotice(null);
      if (point?.mark && !narrow) inputRef.current?.focus({ preventScroll: true });
    }
    wasArmed.current = !!point?.armed;
  }, [point?.armed, point?.mark, narrow, inputRef, setNotice]);
  const blocked = sendBlocked(session);
  const checking = useRef(false);
  // A send waiting for its selection check is aimed at the thread shown when Send was pressed (fix batch 1, BLOCK 1).
  // While it waits a second Send is refused (the text stays); New chat and Stop cancel it.
  const waitingRef = useRef<SendTarget | null>(null);
  const [waiting, setWaiting] = useState(false);
  const cancelWaiting = useCallback(() => {
    waitingRef.current = null;
    checking.current = false;
    setWaiting(false);
  }, []);
  const send = (text = ctl.draft, continuing = false) => {
    if (!text.trim() || codePointLength(text) > AGENT_MESSAGE_MAX || showStop || sendDisabled || checking.current || sendBlocked(getSession(scope))) return;
    const target = sendTarget(scope);
    const parallel = continuing ? continueHere : choice.on;
    if (parallel && frame) {
      target.frame = frame;
      target.newFrameThread = !continuing && choice.newThread;
      target.checkFrame = choice.check;
      target.accepted = () => {
        choice.clear();
        ctl.setDraft(d => d === text ? "" : d);
        setNotice(null);
        setExcluded(new Set());
      };
    }
    if (!checkSend) return sendNow(text, undefined, target);
    const check = checkSend();
    if (!check) return sendNow(text, null, target);
    checking.current = true;
    waitingRef.current = target;
    setWaiting(true);
    const done = () => {
      if (waitingRef.current !== target) return false;
      cancelWaiting();
      return true;
    };
    void check.then(
      (r) => {
        if (!done()) return;
        const line = r.ok ? r.confirm() : r.line;
        if (line) setNotice(line);
        else if (r.ok) sendNow(text, r.selection, target);
      },
      () => void done(),
    );
  };
  /**
   * The draft clears only when the send starts. A send the server hands back (busy, gone) goes back into the composer
   * and leaves the thread only when the composer is empty; with another draft there, its turn and error stay in the
   * thread (fix batch 2, B5).
   */
  const sendNow = (text: string, checked: SiteSelectionContext | null | undefined, target: SendTarget) => {
    const problem = point?.check();
    if (problem) return setNotice(problem);
    if (point?.mark) target.point = { mark: point.mark, check: point.check, accepted: point.clear };
    const run = startChat(scope, text, getContext(excluded, checked), target, collection.picked);
    if (!run) {
      setNotice("Not sent: the chat changed. Your message is still here.");
      return;
    }
    setNotice(null);
    if (!target.frame) ctl.setDraft((d) => (d === text ? "" : d));
    ctl.setView("thread");
    apply(dispatch({ type: "send" }));
    if (!target.frame) setExcluded(new Set());
    void run.then(({ end, withdraw, notice, completed }) => {
      // The person can pick more while the answer streams. Consume only the picks sent with this turn.
      const current = currentCollection.current;
      if (completed && collection.picked.length && current.key === collection.key) {
        current.select(current.picked.filter(n => !collection.picked.includes(n)));
      }
      if (target.frame) {
        if (notice) setNotice(notice);
        return;
      }
      if (end === "ended") {
        // Stop can beat acceptance. Clear only this draft's point, never a replacement.
        if (point?.mark) point.clear();
        return;
      }
      const back = !live.current.text.trim();
      if (back) {
        withdraw();
        ctl.setDraft(text);
      }
      if (end === "invalid") return setNotice(notice ?? "Check your picks.");
      setNotice(end === "busy" ? "This canvas is answering in another tab." : back ? "That chat was deleted in another tab. This is a new chat; your message is back." : "That chat was deleted in another tab. This is a new chat.");
    });
  };
  // Deleting the open thread puts focus in the composer (fix batch 2, W4); the list places it for the other cases.
  const threadCtl = {
    ...ctl,
    openConversation: async (c: Conversation) => {
      const previous = getSession(scope).conversationId;
      const result = await ctl.openConversation(c);
      if (result === "opened" && c.id !== previous) {
        live.current.point?.clear();
        choice.clear();
        if (drafts.current.has(c.id) || session.frames.some(r => r.conversationId === c.id)) switchDraft(previous, c.id);
      }
      return result;
    },
    deleteConversation: async (id: string) => {
      const open = getSession(scope).conversationId === id;
      const ok = await ctl.deleteConversation(id);
      if (ok) drafts.current.delete(id);
      if (ok && open) {
        live.current.point?.clear();
        apply("composer");
      }
      return ok;
    },
  };
  const newChat = () => {
    cancelWaiting();
    setNotice(null);
    point?.clear();
    choice.clear();
    resetSession(scope);
    const kept = drafts.current.get(NEW_CHAT);
    if (kept !== undefined && !ctl.draft) {
      ctl.setDraft(kept);
      drafts.current.delete(NEW_CHAT);
    }
    ctl.setView("thread");
    inputRef.current?.focus();
  };
  // The canvas sidebar's Chats tab acts through these same actions, and the dock opens on the result (W2-4a fix 1, B1).
  const hostActions = useRef<DockThreadActions | null>(null);
  hostActions.current = {
    open: async (c) => {
      if (!loop.busy) loop.setOpen(false);
      const r = await threadCtl.openConversation(c);
      if (r !== "stale") apply(dispatch({ type: "open", thread: hasThread() }));
      return r;
    },
    newChat: () => {
      if (!loop.busy) loop.setOpen(false);
      newChat();
      apply(dispatch({ type: "open", thread: false }));
      apply("composer");
    },
    remove: threadCtl.deleteConversation,
  };
  useEffect(() => registerDockThreadActions(scope, { open: (c) => hostActions.current!.open(c), newChat: () => hostActions.current!.newChat(), remove: (id) => hostActions.current!.remove(id) }), [scope]);
  const stop = useCallback(() => {
    if (loop.busy) return loop.stop();
    if (choice.full) return;
    cancelWaiting();
    stopChat(scope, choice.stop);
    dispatch({ type: "stop" });
  }, [scope, dispatch, cancelWaiting, choice.stop, choice.full, loop.busy, loop.stop]);

  // The session drives busy: S3 stays, S0 shows the working capsule, S6 turns into the done capsule.
  useEffect(() => {
    apply(dispatch({ type: "busy", busy }), false);
  }, [busy, dispatch, apply]);

  // W1-C: the first open shows the composer while the thread restores; when it lands, the dock opens on it unless the
  // person already typed or moved on.
  /** The answer that streamed in this page (the only one the live region reads out). */
  const liveTurn = useRef<string | null>(null);
  /** The controller of the frame run the dock last showed as running. */
  const lastFrameRun = useRef<AbortController | null>(null);
  const lastThread = useRef(session.thread);
  useEffect(() => {
    const was = lastThread.current;
    lastThread.current = session.thread;
    // Only a thread with turns opens the tall panel (fix batch 1, NIT 2), like a normal reopen.
    if (was === "loading" && session.thread === "ready" && session.turns.length > 0 && stateRef.current.view === "focus" && !live.current.text.trim()) apply(dispatch({ type: "openThread" }), false);
  }, [session.thread, session.turns.length, dispatch, apply, stateRef]);

  // Done capsule: 6s, paused while hovered or focused.
  useEffect(() => {
    if (state.view !== "done" || hold) return;
    const t = setTimeout(() => apply(dispatch({ type: "doneTimeout" }), false), DONE_MS);
    return () => clearTimeout(t);
  }, [state.view, hold, dispatch, apply]);
  useEffect(() => {
    if (state.view !== "done") setHold(false);
  }, [state.view]);

  useEffect(() => {
    if (scope.type !== "canvas" || hidden) return;
    return registerDraft(scope.canvasId, draft => {
      if (ctl.draft && ctl.draft !== draft) throw new Error("The composer already has an unsent draft.");
      ctl.setDraft(draft);
      setInstantExit(false);
      apply(dispatch({ type: "open", via: "key", thread: hasThread() }));
    });
  }, [scope, hidden, ctl.draft, ctl.setDraft, dispatch, apply]);

  // Ask buttons elsewhere (library store) and the canvas `A` key.
  const lastRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === lastRequest.current) return;
    lastRequest.current = openRequest;
    if (openRequest) apply(dispatch({ type: "open", thread: hasThread() }));
  }, [openRequest, dispatch, apply]);
  useEffect(() => {
    if (!hotkey) return;
    return onOpenAgentDock(() => {
      setInstantExit(false);
      apply(dispatch({ type: "open", via: "key", thread: hasThread() }));
    });
  }, [hotkey, dispatch, apply]);
  // Layout effects: the host swaps the Inspector out in the same frame the column appears (no frame with both).
  useLayoutEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);
  useLayoutEffect(() => {
    onPinnedChange?.(pinned);
  }, [pinned, onPinnedChange]);
  // W2-3: the dock opens (not into a thread) and the image form with it, in one commit: the closed-dock effect below
  // would otherwise close the form, and its onClose would drop the recipe that asked for it.
  const lastMake = useRef(makeRequest);
  useEffect(() => {
    if (makeRequest === lastMake.current) return;
    lastMake.current = makeRequest;
    if (!makeRequest || !make || loop.busy) return;
    loop.setOpen(false);
    setImageOpen(true);
    if (!isOpen(stateRef.current)) dispatch({ type: "open" });
    // Focus after the form mounts; Remix selects the pre-filled text for editing.
    // The form can mount a few frames later on a slow machine: wait for its field, so Remix still selects the text.
    let left = 30;
    const step = () => {
      const f = asideRef.current?.querySelector<HTMLTextAreaElement>('[data-testid="prompt-input"]');
      if (!f) return void (--left > 0 && requestAnimationFrame(step));
      f.focus({ preventScroll: true });
      if (make.selectPrompt) f.select();
    };
    requestAnimationFrame(step);
  }, [makeRequest, make, dispatch, stateRef, loop.busy, loop.setOpen]);
  const lastClose = useRef(closeRequest);
  useEffect(() => {
    if (closeRequest === lastClose.current) return;
    lastClose.current = closeRequest;
    if (stateRef.current.pinned) {
      // The column leaves at once where it is (the Inspector takes the slot): an animated exit would fly the panel
      // across the canvas while the dock unpins under it (design/1d Inspect swap, a 288px frame).
      setInstantExit(true);
      dispatch({ type: "unpin" });
    }
    apply(dispatch({ type: "close" }), false);
  }, [closeRequest, dispatch, apply, stateRef]);
  // "View on canvas" under a pinned panel (3z NIT 17, WARN 7): on a phone the chat sheet covers the canvas, so it closes.
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  useEffect(() => {
    const onView = () => {
      if (narrowRef.current) apply(dispatch({ type: "close" }), false);
    };
    window.addEventListener(VIEW_ON_CANVAS_EVENT, onView);
    return () => window.removeEventListener(VIEW_ON_CANVAS_EVENT, onView);
  }, [dispatch, apply]);
  // Under 640px there is no column: a pinned dock becomes the sheet, so the reducer unpins too, and Esc, Collapse and
  // an outside press work on it again (review 1z W14). Focus stays where it is.
  useEffect(() => {
    if (narrow && state.pinned) dispatch({ type: "unpin" });
  }, [narrow, state.pinned, dispatch]);

  // The item view (/i/<id>) is a z-50 modal under the dock's z 60: while it is open the dock rests on its capsule, and
  // when it closes the dock comes back as it was, with focus on the card that opened the item (review 1z).
  const pathname = unscopedPath(usePathname() ?? "/");
  const itemView = pathname?.startsWith("/i/") ? pathname.slice(3) : null;
  const beforeItem = useRef<{ view: DockView; pinned: boolean; item: string } | null>(null);
  const focusCard = useRef<string | null>(null);
  useEffect(() => {
    const s = stateRef.current;
    if (itemView !== null) {
      if (beforeItem.current || !isOpen(s)) return;
      beforeItem.current = { view: s.view, pinned: s.pinned, item: itemView };
      if (s.pinned) dispatch({ type: "unpin" });
      dispatch({ type: "close" });
      return;
    }
    const b = beforeItem.current;
    if (!b) return;
    beforeItem.current = null;
    if (b.pinned) dispatch({ type: "pin" });
    else dispatch(b.view === "thread" ? { type: "openThread" } : { type: "open", thread: hasThread() });
    let id = b.item;
    try {
      id = decodeURIComponent(b.item);
    } catch {
      // a malformed path: the composer takes focus
    }
    focusCard.current = id;
  }, [itemView, dispatch, stateRef]);
  useEffect(() => {
    const id = focusCard.current;
    if (!id || !open) return;
    focusCard.current = null;
    const card = [...(container?.querySelectorAll<HTMLElement>('[data-testid="agent-result-card"]') ?? [])].find((c) => c.dataset.itemId === id);
    (card ?? inputRef.current)?.focus();
  });

  // useChrome re-measures on body transitionend: tell it the measured parts changed (open, pin, view, geometry), and
  // again when a Motion layout or enter/exit animation settles (a rect read mid-FLIP is the old box).
  const ping = useCallback(() => asideRef.current?.dispatchEvent(new Event("transitionend", { bubbles: true })), []);
  const viewKey = `${state.view}:${rowsOf(ctl.draft)}:${imageOpen}`;
  useEffect(() => {
    const raf = requestAnimationFrame(ping);
    return () => cancelAnimationFrame(raf);
  }, [open, pinned, box, container, viewKey, ping]);

  // Esc ladder and Mod+. (capture: they run before the aside stops propagation).
  const text = ctl.draft;
  const live = useRef({ text, busy: busy || waiting, imageOpen, make, point });
  live.current = { text, busy: busy || waiting, imageOpen, make, point };
  /** A deliberate close of the image form also drops its unapproved estimate (no stale Run after reopening). */
  const closeImage = useCallback(() => {
    setImageOpen(false);
    live.current.make?.onClose?.();
  }, []);
  // A closed dock forgets the image form, so reopening it never mounts the form over the composer (Neon WARN 7).
  useEffect(() => {
    if (!open && live.current.imageOpen) closeImage();
  }, [open, closeImage]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ".") {
        if (!live.current.busy) return;
        e.preventDefault();
        stop();
        return;
      }
      if (e.key !== "Escape") return;
      const at = document.activeElement;
      const aside = asideRef.current;
      if (!aside || !at || !aside.contains(at)) return;
      // A popover in the dock (the cost confirm, the board picker) takes Esc first.
      if (at.closest('[data-testid="estimate-confirm"], [data-testid="make-settings"], [data-testid="make-settings-chip"][aria-expanded="true"], [data-testid="agent-save-picker"], [data-testid="canvas-confirm"], [data-testid="agent-fix-form"], [data-testid="agent-thread-rename"], [data-testid="agent-delete-confirm"]')) return;
      e.stopPropagation();
      e.preventDefault();
      // The image form closes before the dock wherever focus is in it (dock intent decision 1, Neon WARN 7); focus goes
      // back to its toggle.
      if (live.current.imageOpen) {
        closeImage();
        aside.querySelector<HTMLElement>('[data-testid="agent-image-toggle"]')?.focus();
        return;
      }
      collapse("esc");
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [collapse, stop, closeImage]);

  // A pointerdown outside the dock: S1 empty → S0, S3/S5 → S6 during a run (§8). Pinned ignores it.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const s = stateRef.current;
      if (s.pinned || (s.view !== "focus" && s.view !== "thread")) return;
      const t = e.target;
      if (!(t instanceof Element) || asideRef.current?.contains(t) || t.closest('[data-hotkey-boundary], [data-testid="canvas-point-surface"]')) return;
      // An open image form with text counts as a draft too: an outside press never hides a prompt.
      const imageDraft = live.current.imageOpen && !!live.current.make?.value.trim();
      apply(dispatch({ type: "outside", draftEmpty: !live.current.text.trim() && !imageDraft }), false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [dispatch, apply, stateRef]);

  // The 390 sheet is a modal dialog with a Tab trap (S3/S5); over the item modal the dock holds Tab too.
  const overTrap = useDockTrap(open && !!trapOver, trapOver);
  const trap = open && (sheet || (!!trapOver && overTrap));
  // A host sheet over the hidden dock (the canvas sidebar or Inspector at 390) holds Tab instead (W2-4a fix 1, W2).
  useFocusTrap(asideRef, trap && !!container && !hostSheetOpen, toggleRef);

  // Declared after the trap: its cleanup returns focus to the opener first, then this moves it to the target.
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    const t = p.t;
    const aside = asideRef.current;
    const pick = (id: string) => aside?.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const el =
      t === "composer" ? inputRef.current : t === "expand" ? pick("agent-expand") : t === "capsule" ? toggleRef.current : t === "open" ? (pick("agent-open") ?? pick("agent-stop")) : t === "stop" ? pick("agent-stop") : t === "view" ? pick("agent-view") : null;
    if (el || --p.left <= 0) pending.current = null;
    el?.focus({ preventScroll: true });
  });

  const drag = useSheetDrag(() => {
    setInstantExit(true);
    setFadeIn(true);
    setDragGen((n) => n + 1);
    apply(dispatch({ type: "esc" }));
  }, reduced);
  useEffect(() => {
    if (!sheet) drag.y.set(0);
  }, [sheet, drag.y]);

  const activity = loop.open ? { ...activityOf([]), verb: loop.stopping ? "Stopping…" : "Design loop", toolLine: loop.counter } : choice.stop
    ? { ...activityOf(choice.stop.turns), toolLine: choice.stop.frame.name }
    : activityOf(session.turns);
  const rows = rowsOf(text);
  const view = state.view;
  const pillKind = pinned || view === "focus" || view === "thread" ? "composer" : view === "working" ? "working" : view === "done" ? "done" : "capsule";
  const panelShown = pinned || view === "focus" || view === "thread";
  const panelTall = !loop.open && (pinned || view === "thread");
  // W1-C: the folded dock names its thread: title, last line, Show thread.
  const lastTurn = session.turns.at(-1);
  const pendingTurn = choice.stop?.turns.at(-1) ?? lastTurn;
  // The done capsule reports the run that ended. A frame run in a thread that is not open keeps its finished row (and
  // its own turns) in the session; a plain run, or a frame run in the open thread, ends in the open thread's turns.
  if (choice.stop) lastFrameRun.current = choice.stop.controller;
  else if (session.busy) lastFrameRun.current = null;
  const endedRow = !session.busy && lastFrameRun.current ? session.frames.find((r) => !r.live && r.controller === lastFrameRun.current) : undefined;
  const endedTurn = endedRow ? endedRow.turns.at(-1) : lastTurn;
  const ended = endedRow ? activityOf(endedRow.turns) : activity;
  const outcome = loop.open ? loop.outcome : endedTurn?.role === "assistant" && endedTurn.status === "done" ? "done" : endedTurn?.role === "assistant" && endedTurn.status === "stopped" ? "stopped" : "error";
  if (session.busy) liveTurn.current = lastTurn?.id ?? null;
  const threadLine =
    view === "focus" && !panelTall && lastTurn
      ? { last: (lastTurn.role === "user" ? userMessageLine(lastTurn.text) : turnText(lastTurn)).replace(/\s+/g, " ").trim().slice(0, 140) }
      : null;
  // One animated mark at a time: while the thread shows its activity row, the pill's mark rests (review design/1d NIT 19).
  const pattern: MarkPattern = state.view === "done" && outcome === "done" ? "done" : busy && !panelTall ? activity.pattern : "idle";

  // Pin and unpin use the SIZE spring on one clock; panel growth uses the .35s ease-out.
  const lastPinned = useRef(pinned);
  const pinMoved = lastPinned.current !== pinned;
  useEffect(() => {
    lastPinned.current = pinned;
  }, [pinned]);
  const panelLayout = pinMoved ? pinLayout(reduced) : growLayout(reduced);
  // The pill measures its layout on every render, so a re-render right after the pin would restart its move on the
  // shell clock and leave it ~220px behind the panel. While a pin move runs it keeps the panel's clock and key until
  // its own layout animation completes (review design/2y WARN 11).
  const [pillPinMove, setPillPinMove] = useState(false);
  if (pinMoved && !reduced && !pillPinMove) setPillPinMove(true);
  // The thread slot's height lives here so unpin can set it before the layout FLIP measures (dock.md §12 Must 8): an
  // animated height would still be "auto" at measure time, the FLIP would scale the panel from the wrong box, and the
  // panel would jump past the top for one frame. Motion animates this same value for the grow and the fold.
  const slotHeight = useMotionValue<number | string>("auto");
  // The tray's measured height: the floating thread slot takes the rest of the panel height.
  const [trayH, setTrayH] = useState(0);
  const trayRo = useRef<ResizeObserver | null>(null);
  const trayRef = useCallback((el: HTMLDivElement | null) => {
    trayRo.current?.disconnect();
    trayRo.current = null;
    if (!el) return;
    setTrayH(el.offsetHeight);
    if (typeof ResizeObserver === "undefined") return;
    trayRo.current = new ResizeObserver(() => setTrayH(el.offsetHeight));
    trayRo.current.observe(el);
  }, []);

  if (!container || !box) return null;

  const viewportH = box.height;
  const threadH = Math.max(300, Math.min(viewportH * 0.68, 680) - 64);
  const pillW = pinned ? "100%" : sheet ? "100%" : pillKind === "composer" ? (narrow ? "calc(100% - 16px)" : 520) : pillKind === "capsule" ? (narrow ? "calc(100% - 24px)" : 440) : "auto";
  const pillH = pillKind === "composer" ? (rows > 1 ? undefined : 56) : 52;
  const radius = sheet ? 0 : rows > 1 && pillKind === "composer" ? 20 : 28;
  const swap = swapMotion(reduced);
  const pv = sheet ? sheetMotion(reduced) : panelMotion(reduced, fadeIn ? "key" : state.via);
  const panelVariants = {
    initial: pv.initial || {},
    animate: { ...pv.animate, transition: pv.transition },
    exit: (instant: boolean) => (instant ? { opacity: 0, transition: { duration: 0 } } : { ...pv.exit, transition: pv.exitTransition }),
  };
  const scrimOn = !narrow && !pinned && (view === "focus" || view === "thread") && !hidden;
  // Layout (FLIP) animation runs only when pin or sheet changes; the grow and fold are a real height tween (slot).
  const layoutKey = `${pinned}:${sheet}`;
  const fill = pinned || sheet;
  const slot = slotMotion(reduced, narrow ? 56 : 44, fill ? "auto" : Math.max(0, threadH - trayH));
  // Unpin: the final height at once. The value for motion (so it never writes "auto" back), and the DOM through
  // SlotHeightNow below, whose layout effect runs before the panel's layout FLIP measures.
  const unpinHeight = pinMoved && !fill ? (slot.animate.height as number) : null;
  if (unpinHeight !== null && slotHeight.get() !== unpinHeight) slotHeight.jump(unpinHeight);
  const header = panelTall ? (
    <motion.div layout={reduced ? false : "position"} layoutDependency={layoutKey} transition={panelLayout} {...(sheet ? drag.handlers : {})} className={cn("shrink-0", sheet && "touch-none select-none")}>
      {sheet ? <div aria-hidden className="mx-auto mt-2 mb-1 h-1 w-9 rounded-full bg-gray-700" /> : null}
      <ThreadHeader
        scope={scope}
        title={title}
        ctl={ctl}
        onNew={newChat}
        pin={canPin && !narrow ? { pinned, toggle: () => apply(dispatch({ type: pinned ? "unpin" : "pin" })) } : undefined}
        onCollapse={pinned ? undefined : () => collapse("collapse")}
      />
    </motion.div>
  ) : null;
  const scrollTray = loop.open || imageOpen;
  const tray = (
    <motion.div
      ref={trayRef}
      layout={!reduced}
      layoutDependency={layoutKey}
      transition={panelLayout}
      data-testid="agent-tray"
      style={scrollTray ? { maxHeight: Math.max(120, box.height - kb - 240) } : undefined}
      className={cn(
        "flex shrink-0 flex-col gap-1.5 px-2.5 py-2",
        scrollTray && "overflow-y-auto overscroll-contain",
        panelTall && "border-t border-gray-800",
      )}
    >
      {loop.open && (
        <DesignLoop loop={loop} focusComposer={() => apply("composer")} jump={id => {
          if (!props.loopTargetExists?.(id)) return false;
          onViewPlaced?.([id]);
          apply(dispatch({ type: "close" }));
          return true;
        }} />
      )}
      {!composingLoop && <>
      {visible.length || contextLine ? (
        <div className="flex min-w-0 items-center gap-2">
          <Stubs stubs={visible} onExclude={exclude} reduced={reduced} />
          {contextLine}
        </div>
      ) : null}
      {blocked === "failed" ? (
        <div role="alert" className="flex min-w-0 items-center gap-2 px-1 text-[13px] leading-[18px] text-amber-200" data-testid="agent-thread-failed">
          <span className="min-w-0 flex-1">{session.threadsNote ?? "Chat history could not be loaded."} Send waits until it loads.</span>
          <button type="button" data-testid="agent-thread-retry" onClick={() => void ctl.retry()} className="h-8 shrink-0 rounded-full px-2.5 text-xs text-white hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11">
            Retry
          </button>
          <button type="button" data-testid="agent-thread-new" onClick={newChat} className="h-8 shrink-0 rounded-full px-2.5 text-xs text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11">
            New chat
          </button>
        </div>
      ) : blocked ? (
        <p role="status" className="px-1 text-[13px] leading-[18px] text-gray-400" data-testid="agent-thread-pending">
          {PENDING_LINE[blocked]}
        </p>
      ) : null}
      {threadLine ? (
        <div className="flex min-w-0 items-center gap-2 px-1 text-[13px] leading-[18px]" data-testid="agent-thread-line">
          <p className="min-w-0 flex-1 truncate text-gray-400">
            <span className="text-gray-200">{ctl.threadTitle}</span>
            {threadLine.last ? <span> · {threadLine.last}</span> : null}
          </p>
          <button type="button" data-testid="agent-show-thread" onClick={() => { loop.setOpen(false); apply(dispatch({ type: "expand" })); }} className="h-8 shrink-0 rounded-full px-2.5 text-xs text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11">
            Show thread
          </button>
        </div>
      ) : null}
      {scope.type === "canvas" && last && continueOffered(session, last) && (
        <p className="px-1 text-xs text-gray-300">
          {continueHere ? "Continue keeps the same text and style limits on this frame." : "Continue will use all tools."}
        </p>
      )}
      <FrameRequests session={session} choice={choice} open={row => {
        loop.setOpen(false);
        // The draft, the mark and the Parallel choice change only when the row opened (a pending thread operation or
        // a running chat refuses it).
        if (row.conversationId !== session.conversationId && openFrameRun(scope, row)) {
          point?.clear();
          choice.clear();
          setNotice(null);
          if (row.conversationId) switchDraft(session.conversationId, row.conversationId);
        }
        ctl.setView("thread");
        apply(dispatch({ type: "openThread" }));
      }} />
      {notice ? (
        <p role="status" className="px-1 text-[13px] leading-[18px] text-amber-200" data-testid="agent-send-notice">
          {notice}
        </p>
      ) : null}
      {make && imageOpen ? <ImageForm make={make} autoFocus /> : null}
      <div className={cn(
        "flex min-w-0 items-center gap-0.5 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11 pointer-coarse:[&_select]:min-h-11",
        imageOpen && "border-t border-white/[.06] pt-1",
      )}>
        {make ? (
          <button
            type="button"
            data-testid="agent-image-toggle"
            aria-label="Make an image"
            aria-expanded={imageOpen}
            title="Make an image (its own prompt and Generate)"
            onClick={() => { loop.setOpen(false); imageOpen ? closeImage() : setImageOpen(true); }}
            className="mr-1 grid size-8 shrink-0 place-items-center rounded-full text-gray-400 hover:bg-gray-800 hover:text-white aria-expanded:bg-gray-700 aria-expanded:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:size-11"
          >
            <ImagePlus className="size-3.5" aria-hidden />
          </button>
        ) : null}
        <ModelPicker scope={scope} ctl={ctl} />
        {loopCanvas && !loop.open && (
          <button type="button" data-testid="agent-loop-toggle" aria-label="Design loop" title="Design loop" disabled={busy || waiting}
            className="flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-white/30 disabled:opacity-50 max-sm:size-11 max-sm:justify-center"
            onClick={() => {
              if (imageOpen) closeImage();
              if (point?.armed) point.clear();
              loop.setOpen(true);
              apply("composer");
            }}>
            <Repeat2 className="size-4" aria-hidden />
            {!narrow && !pinned && !point?.mark && "Design loop"}
          </button>
        )}
        <span className="flex-1" />
        {point && (
          <button type="button" data-testid={point.mark ? "agent-point-chip" : "agent-point"}
            aria-pressed={point.mark ? undefined : point.armed}
            aria-label={point.mark ? `Remove ${point.mark.kind === "box" ? "box" : "point"} at ${markLabel(point.mark)}` : point.armed ? "Cancel Point" : "Point"}
            title={point.mark ? (point.mark.kind === "box" ? "Remove box" : "Remove point") : "Click for a point or drag for a box. Escape cancels."}
            onClick={() => {
              setNotice(null);
              if (point.armed || point.mark) return point.clear();
              if (!pinned && state.view === "thread") dispatch({ type: "collapse" });
              point.arm();
              anchorRef?.current?.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true });
            }}
            className={cn("flex h-8 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-xs tabular-nums hover:bg-gray-700 hover:text-white focus-visible:outline-2 focus-visible:outline-white/30 max-sm:h-11",
              point.armed || point.mark ? "bg-gray-800 text-white" : "text-gray-300")}>
            <Crosshair aria-hidden className="size-4" />
            {point.mark?.kind === "box" && narrow ? (
              <span className="leading-4">{point.mark.x}, {point.mark.y}<br />{point.mark.w} × {point.mark.h}</span>
            ) : point.mark ? markLabel(point.mark) : point.armed ? "Tap or drag" : "Point"}
            {point.armed || point.mark ? <X aria-hidden className="size-3.5" /> : null}
          </button>
        )}
        {!panelTall ? (
          <button
            type="button"
            data-testid="agent-expand"
            aria-label="Show the thread"
            title="Show the thread"
            onClick={(e) => {
              loop.setOpen(false);
              expandedFromButton.current = document.activeElement === e.currentTarget;
              apply(dispatch({ type: "expand" }));
            }}
            className="grid size-8 shrink-0 place-items-center rounded-full text-gray-400 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:size-11"
          >
            <Maximize2 className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>
      </>}
    </motion.div>
  );

  return createPortal(
    <MotionConfig reducedMotion="user">
      <aside
        ref={asideRef}
        role={trap ? "dialog" : "complementary"}
        aria-modal={trap ? true : undefined}
        aria-label="Agent chat"
        data-testid={open ? "agent-dock" : undefined}
        data-dock-view={view}
        data-thread={session.thread}
        data-pinned={pinned || undefined}
        data-hotkey-boundary=""
        tabIndex={-1}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // The document's most recently opened focus trap handles Tab, including a confirm over this sheet.
          if (e.key !== "Tab") e.stopPropagation();
        }}
        style={{
          position: "fixed",
          top: box.top,
          height: box.height,
          left: pinned ? box.left + box.width - PIN_WIDTH : box.left,
          width: pinned ? PIN_WIDTH : box.width,
          zIndex: 60,
          pointerEvents: pinned ? "auto" : "none",
          visibility: hostSheetOpen ? "hidden" : undefined,
        }}
        // Clip the sheet's solid overscroll fill to its anchor so it cannot cover the bottom canvas rail.
        className={cn("outline-none", sheet && anchorRef && "overflow-clip", pinned && "border-l border-gray-800 bg-gray-950")}
      >
        <AnimatePresence>
          {scrimOn ? <Scrim key="scrim" origin={box} transition={scrimTransition(reduced)} /> : null}
        </AnimatePresence>
        <motion.div
          className="pointer-events-none absolute inset-0"
          animate={hidden ? (reduced ? { opacity: 0 } : { opacity: 0, y: 16 }) : reduced ? { opacity: 1 } : { opacity: 1, y: 0 }}
          transition={reduced ? REDUCED : { duration: 0.16, ease: [0.23, 1, 0.32, 1] }}
          inert={hidden || undefined}
        >
          <motion.div
            data-testid="agent-dock-stack"
            style={{
              bottom: pinned ? 0 : sheet ? kb : (narrow ? bottom.narrow : bottom.wide) + kb,
              left: pinned || narrow ? 0 : Math.max(0, Math.min(insetLeft, box.width - FLOAT_MIN)),
              y: sheet ? drag.y : 0,
            }}
            className={cn(
              "absolute inset-x-0 flex flex-col-reverse",
              pinned ? "top-0 gap-3 px-3 pb-3" : sheet ? "items-stretch" : "items-center gap-2",
            )}
          >
            {/* The pill shell: never unmounted, so the mark is one element in every state (§12 item 6). */}
            <div className={cn("relative flex w-full justify-center", sheet && "after:absolute after:inset-x-0 after:top-full after:h-40 after:bg-[rgb(21_21_21)]")}>
              {/* The cost confirm takes the tray's own width so its edges line up with the tray and the panel, with no
                  tray or panel border showing at its sides (review design/1d WARN 16). */}
              {confirm ? (
                <div
                  data-testid="agent-confirm-slot"
                  style={pillW === "auto" ? undefined : { width: pillW }}
                  className="pointer-events-auto absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2 [&>[data-testid=estimate-confirm]]:w-full"
                >
                  {confirm}
                </div>
              ) : null}
              <motion.div
                layout={!reduced}
                layoutDependency={pillPinMove ? layoutKey : undefined}
                transition={pillPinMove ? growLayout(reduced) : shellLayout(reduced)}
                onLayoutAnimationComplete={() => {
                  setPillPinMove(false);
                  ping();
                }}
                data-testid="agent-pill"
                data-kind={pillKind}
                onPointerEnter={() => view === "done" && setHold(true)}
                onPointerLeave={() => setHold(false)}
                onFocus={() => view === "done" && setHold(true)}
                onBlur={() => setHold(false)}
                style={{ borderRadius: radius, width: pillW, height: pillH, minWidth: pillKind === "working" ? 240 : undefined, maxWidth: pillKind === "working" || pillKind === "done" ? (narrow ? "calc(100% - 24px)" : 460) : undefined }}
                className={cn(
                  "pointer-events-auto relative flex min-h-[52px] items-center text-white",
                  MATERIAL,
                  // One focus ring on the pill's own outline for its main control (rest toggle, working Open, done View),
                  // so it follows the capsule radius and never cuts text (review WARN 8). Stop keeps its own outline.
                  "has-[[data-pill-ring]:focus-visible]:ring-2 has-[[data-pill-ring]:focus-visible]:ring-[rgb(255_255_255/.32)]",
                  sheet && "pb-[env(safe-area-inset-bottom)] shadow-none",
                  pinned && "bg-gray-900",
                )}
              >
                <motion.span layout={reduced ? false : "position"} className="grid size-9 shrink-0 place-items-center self-center pl-2">
                  <MatrixMark pattern={pattern} reduced={reduced} />
                </motion.span>
                {/* popLayout: the leaving content fades out of flow while the new one fades in, so the pill always shows
                    text or controls next to the mark (§12 item 6, review BLOCK 6). */}
                <AnimatePresence mode="popLayout" initial={false}>
                <motion.div key={pillKind} layout={reduced ? false : "position"} initial={swap.initial} animate={swap.animate} exit={{ ...swap.exit, transition: swap.exitTransition }} transition={swap.transition} className="flex h-full min-w-0 flex-1 items-center">
                  <LeavingSnapshot>
                  {pillKind === "capsule" ? (
                    <>
                      <button
                        ref={toggleRef}
                        type="button"
                        data-testid="agent-dock-toggle"
                        aria-label="Open agent chat"
                        title="Agent chat"
                        aria-expanded={false}
                        onClick={() => {
                          setInstantExit(false);
                          apply(dispatch({ type: "open", via: "pointer", thread: hasThread() }));
                        }}
                        data-pill-ring
                        className="absolute inset-0 rounded-full outline-none"
                      />
                      <span className="pointer-events-none min-w-0 flex-1 truncate pl-1 text-sm text-gray-400">{text.trim() ? text : placeholder}</span>
                      {countLabel ? <span aria-live="polite" className="pointer-events-none mr-1.5 max-w-[55%] shrink-0 truncate rounded-full bg-gray-800 px-2 py-1 text-xs tabular-nums text-gray-300">{countLabel}</span> : null}
                      {kbd && !narrow ? (
                        <kbd className="pointer-events-none mr-3 grid h-7 min-w-7 shrink-0 place-items-center rounded-md border border-gray-700 bg-gray-800 px-1.5 font-sans text-xs font-medium text-gray-300">{kbd}</kbd>
                      ) : (
                        <span className="w-3" />
                      )}
                    </>
                  ) : pillKind === "working" ? (
                    <WorkingPill stopping={loop.stopping} activity={activity} reduced={reduced} narrow={narrow} onOpen={() => apply(dispatch({ type: "openThread" }))} onStop={choice.full ? undefined : stop} />
                  ) : pillKind === "done" ? (
                    <DonePill
                      caption={loop.open ? loop.label : undefined}
                      outcome={outcome}
                      placed={ended.placed}
                      narrow={narrow}
                      showsPlaced={outcome === "done" && !!onViewPlaced && ended.placedIds.length > 0}
                      onView={() => {
                        // With placements on the canvas, View shows them there (focus + highlight) and the dock rests;
                        // otherwise it reopens the thread.
                        if (outcome === "done" && onViewPlaced && ended.placedIds.length) {
                          onViewPlaced(ended.placedIds);
                          dispatch({ type: "doneTimeout" });
                          apply("capsule");
                        } else apply(dispatch({ type: "openThread" }));
                      }}
                    />
                  ) : (
                    <Composer
                      value={ctl.draft}
                      setValue={ctl.setDraft}
                      loop={composingLoop}
                      stopping={loop.stopping}
                      busy={composingLoop ? loop.busy : showStop || waiting}
                      sending={waiting || (showStop && pendingTurn?.role === "assistant" && !pendingTurn.model)}
                      blocked={composingLoop ? busy || !loop.valid : !!blocked || sendDisabled}
                      placeholder={loop.busy ? "Design loop in progress…" : composingLoop ? "Describe the site to build…" : placeholder}
                      inputRef={inputRef}
                      onSend={() => {
                        if (composingLoop) return void loop.start(text, () => ctl.setDraft(d => d === text ? "" : d));
                        loop.setOpen(false);
                        send();
                      }}
                      onStop={stop}
                      onEmptyBackspace={() => {
                        const lastStub = visible.at(-1);
                        if (!composingLoop && lastStub) exclude(lastStub.id);
                      }}
                      onRecall={() => !composingLoop && ctl.lastSent && ctl.setDraft(ctl.lastSent)}
                      reduced={reduced}
                    />
                  )}
                  </LeavingSnapshot>
                </motion.div>
                </AnimatePresence>
              </motion.div>
            </div>

            <AnimatePresence
              custom={instantExit}
              onExitComplete={() => {
                setInstantExit(false);
                ping();
              }}
            >
              {panelShown ? (
                <motion.div
                  key={`panel-${dragGen}`}
                  custom={instantExit}
                  onAnimationComplete={(def) => {
                    if (def === "animate") setFadeIn(false);
                    ping();
                  }}
                  variants={panelVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                  data-sheet={sheet || undefined}
                  style={{ originX: 0.5, originY: 1 }}
                  className={cn(
                    "pointer-events-auto flex min-h-0 flex-col",
                    pinned ? "min-h-0 w-full flex-1" : sheet ? "w-full" : narrow ? "w-[calc(100%-16px)]" : "w-[520px]",
                  )}
                >
                  <motion.div
                    layout={!reduced}
                    layoutDependency={layoutKey}
                    transition={panelLayout}
                    onLayoutAnimationComplete={ping}
                    data-testid="agent-panel"
                    style={{ borderRadius: pinned ? 0 : sheet ? "20px 20px 0 0" : 20, height: pinned ? "100%" : sheet ? `min(max(52dvh, min(calc(88dvh - 56px), ${viewportH - kb - 56}px)), ${viewportH - kb - 56}px)` : undefined }}
                    className={cn("flex min-h-0 flex-col overflow-hidden", !pinned && MATERIAL, !pinned && panelTall && "bg-gray-950 backdrop-blur-none", sheet && "shadow-none")}
                  >
                    <InertWhileLeaving>
                      <AnimatePresence initial={false}>
                        {panelTall ? (
                          <motion.div
                            key="slot"
                            data-testid="agent-slot"
                            // Its own box on the pin clock, like the tray's position: left to the panel's scale it
                            // ran 24px over the tray on pin and left a 35px hole on unpin (review design/2y WARN 11).
                            layout={!reduced}
                            layoutDependency={layoutKey}
                            transition={panelLayout}
                            initial={slot.initial}
                            animate={{ ...slot.animate, transition: fill || pinMoved ? { duration: 0 } : slot.transition }}
                            exit={{ ...slot.exit, transition: slot.exitTransition }}
                            style={{ height: slotHeight }}
                            className={cn("flex min-h-0 flex-col overflow-hidden", fill ? "flex-1" : "shrink-0")}
                          >
                            <SlotHeightNow height={unpinHeight} />
                            {header}
                            <Collection.Provider value={collection}>
                              <ThreadBody scope={scope} ctl={threadCtl} suggestions={suggestions} onSend={send} reduced={reduced} />
                              {ctl.view === "thread" && <CollectionBar key={collection.key} title={canvasTitle || "New canvas"} />}
                            </Collection.Provider>
                          </motion.div>
                        ) : null}
                      </AnimatePresence>
                      {tray}
                    </InertWhileLeaving>
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {status ? <div className="pointer-events-auto flex justify-center">{status}</div> : null}
          </motion.div>
        </motion.div>
        {/* Screen readers hear the finished answer once, not every streamed token, and never a restored one (W1-C). */}
        <p className="sr-only" aria-live="polite" data-testid="agent-announce">
          {lastTurn && lastTurn.id === liveTurn.current ? announcement(lastTurn) : ""}
        </p>
      </aside>
    </MotionConfig>,
    container,
  );
}

/** The panel that is animating out takes no focus or clicks (its controls belong to a state that is gone). */
/**
 * Writes the slot's height on its parent element during commit (slice 2G, dock.md §12 Must 8). A child's layout effect
 * runs before its ancestors' commit work, so the panel's layout FLIP measures the final box and does not overshoot.
 */
function SlotHeightNow({ height }: { height: number | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current?.parentElement;
    if (slot && height !== null) slot.style.height = `${height}px`;
  }, [height]);
  return <span ref={ref} hidden />;
}

function InertWhileLeaving({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return (
    <div inert={!present || undefined} className="contents">
      {children}
    </div>
  );
}

/**
 * Pill content that is fading out: a static, inert picture of its last markup (controls become plain boxes; ids and
 * test ids are removed), so the pill is never blank and the leaving state adds no second control or test id (§12 item 6).
 */
const ID_ATTRS = ["id", "for", "data-testid", "aria-labelledby", "aria-describedby", "aria-controls", "href", "tabindex"];
function picture(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  const live = root.querySelectorAll<HTMLElement>("*");
  copy.querySelectorAll<HTMLElement>("*").forEach((el, i) => {
    for (const a of ID_ATTRS) el.removeAttribute(a);
    if (!/^(BUTTON|TEXTAREA|INPUT|SELECT|A)$/.test(el.tagName)) return;
    const box = el.ownerDocument.createElement(el.tagName === "TEXTAREA" ? "div" : "span");
    box.className = el.className;
    if (el.getAttribute("style")) box.setAttribute("style", el.getAttribute("style")!);
    const src = live[i];
    if (src instanceof HTMLTextAreaElement || src instanceof HTMLInputElement) box.textContent = src.value || src.placeholder;
    else box.append(...el.childNodes);
    el.replaceWith(box);
  });
  return copy.innerHTML;
}
function LeavingSnapshot({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  const ref = useRef<HTMLDivElement>(null);
  const html = useRef("");
  useLayoutEffect(() => {
    if (present && ref.current) html.current = picture(ref.current);
  });
  if (!present) return <div aria-hidden inert className="contents" dangerouslySetInnerHTML={{ __html: html.current }} />;
  return (
    <div ref={ref} className="contents">
      {children}
    </div>
  );
}
