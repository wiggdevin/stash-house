"use client";
import { CANVAS_ANNOTATIONS_MAX, type CanvasCardNode, type CanvasItemNode, type FrameNode } from "@stash/schema";
import { Check, MessageSquarePlus, Plus, Send, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { Doc } from "yjs";
import { cn } from "@/lib/cn";
import { Button, IconButton, Tooltip } from "@/ui";
import { FLOAT } from "./chrome";
import { CANVAS_NOTE_MAX, resolveCanvasAnnotation, type CanvasNote, type CanvasRegionDraft } from "./annotations";
import { on } from "./utils";
import { screenToWorld, type Size, type Viewport } from "./viewport";

export interface SubmittedNoteRef { id: string; rev: number }

export interface AnnotationsControl {
  armed: boolean;
  notes: readonly CanvasNote[];
  hoveredId: string | null;
  submitRequest: number;
  max: number;
  arm: () => void;
  disarm: () => void;
  toggle: () => void;
  remove: (id: string) => void;
  removeSubmitted: (sent: readonly SubmittedNoteRef[]) => void;
  clearAll: () => void;
  edit: (id: string) => void;
  setHovered: (id: string | null) => void;
  requestSubmit: () => void;
}

type DraftTarget = Omit<CanvasNote, "id" | "rev" | "note">;
type PopoverState =
  | { mode: "new"; target: DraftTarget; text: string }
  | { mode: "edit"; noteId: string; target: DraftTarget; text: string };

let noteSeq = 0;
const nextNoteId = () => `cn_${Date.now().toString(36)}_${++noteSeq}`;

export function useCanvasAnnotations(
  canvasId: string,
  doc: Doc | null,
  frames: readonly FrameNode[],
  items: readonly CanvasItemNode[],
  cards: readonly CanvasCardNode[],
) {
  const [armed, setArmed] = useState(false);
  const [notes, setNotes] = useState<CanvasNote[]>([]);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [liveDrag, setLiveDrag] = useState<CanvasRegionDraft | null>(null);
  const [submitRequest, setSubmitRequest] = useState(0);
  const [limitNotice, setLimitNotice] = useState(false);

  const liveData = useRef({ doc, frames, items, cards, notes, popover });
  liveData.current = { doc, frames, items, cards, notes, popover };

  useEffect(() => {
    setArmed(false);
    setNotes([]);
    setPopover(null);
    setHoveredId(null);
    setLiveDrag(null);
    setLimitNotice(false);
  }, [canvasId, doc]);

  useEffect(() => {
    if (!armed && !popover) return;
    return on([window, "keydown", ((e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (popover) {
        e.preventDefault();
        e.stopPropagation();
        setPopover(null);
        return;
      }
      if (armed) {
        e.preventDefault();
        e.stopPropagation();
        setLiveDrag(null);
        setArmed(false);
      }
    }) as EventListener, true]);
  }, [armed, popover]);

  const arm = useCallback(() => {
    setLimitNotice(false);
    setArmed(true);
  }, []);

  const disarm = useCallback(() => {
    setLiveDrag(null);
    setPopover(null);
    setArmed(false);
  }, []);

  const toggle = useCallback(() => {
    setLimitNotice(false);
    setArmed((v) => {
      if (v) {
        setLiveDrag(null);
        setPopover(null);
      }
      return !v;
    });
  }, []);

  const openDraftAt = useCallback((area: CanvasRegionDraft) => {
    const { doc: d, frames: fs, items: its, cards: cs, notes: cur } = liveData.current;
    if (cur.length >= CANVAS_ANNOTATIONS_MAX) {
      setLimitNotice(true);
      return;
    }
    setLimitNotice(false);
    const target = resolveCanvasAnnotation(d, area, fs, its, cs);
    setPopover({ mode: "new", target, text: "" });
  }, []);

  const savePopover = useCallback((andSubmit = false) => {
    const cur = liveData.current.popover;
    if (!cur) return;
    const clean = cur.text.trim().slice(0, CANVAS_NOTE_MAX);
    if (!clean) return;
    if (cur.mode === "new") {
      const entry: CanvasNote = { id: nextNoteId(), rev: 1, ...cur.target, note: clean };
      setNotes((prev) => (prev.length >= CANVAS_ANNOTATIONS_MAX ? prev : [...prev, entry]));
    } else {
      setNotes((prev) => prev.map((n) => (n.id === cur.noteId ? { ...n, rev: n.rev + 1, note: clean } : n)));
    }
    setPopover(null);
    if (andSubmit) {
      setArmed(false);
      setSubmitRequest((n) => n + 1);
    }
  }, []);

  const remove = useCallback((id: string) => {
    setNotes((prev) => prev.filter((n) => n.id !== id));
    setPopover((cur) => (cur?.mode === "edit" && cur.noteId === id ? null : cur));
    setHoveredId((cur) => (cur === id ? null : cur));
    setLimitNotice(false);
  }, []);

  const removeSubmitted = useCallback((sent: readonly SubmittedNoteRef[]) => {
    if (!sent.length) return;
    const byId = new Map(sent.map((s) => [s.id, s.rev]));
    const openEdit = liveData.current.popover?.mode === "edit" ? liveData.current.popover : null;
    setNotes((prev) => prev.filter((n) => {
      if (byId.get(n.id) !== n.rev) return true;
      // Preserve a note currently being edited with unsaved changes.
      if (openEdit && openEdit.noteId === n.id && openEdit.text !== n.note) return true;
      return false;
    }));
    setPopover((cur) => {
      if (cur?.mode !== "edit") return cur;
      const liveNote = liveData.current.notes.find((n) => n.id === cur.noteId);
      if (!liveNote || byId.get(liveNote.id) !== liveNote.rev) return cur;
      return cur.text !== liveNote.note ? cur : null;
    });
    setLimitNotice(false);
  }, []);

  const clearAll = useCallback(() => {
    setNotes([]);
    setPopover(null);
    setHoveredId(null);
    setLimitNotice(false);
  }, []);

  const edit = useCallback((id: string) => {
    const found = liveData.current.notes.find((n) => n.id === id);
    if (!found) return;
    const { id: _id, rev: _rev, note, ...target } = found;
    setPopover({ mode: "edit", noteId: id, target, text: note });
  }, []);

  const requestSubmit = useCallback(() => {
    setPopover(null);
    setLiveDrag(null);
    setArmed(false);
    setSubmitRequest((n) => n + 1);
  }, []);

  const control: AnnotationsControl = {
    armed,
    notes,
    hoveredId,
    submitRequest,
    max: CANVAS_ANNOTATIONS_MAX,
    arm,
    disarm,
    toggle,
    remove,
    removeSubmitted,
    clearAll,
    edit,
    setHovered: setHoveredId,
    requestSubmit,
  };

  return {
    control,
    popover,
    setPopoverText: (text: string) => setPopover((cur) => (cur ? { ...cur, text: text.slice(0, CANVAS_NOTE_MAX) } : null)),
    closePopover: () => setPopover(null),
    savePopover,
    openDraftAt,
    liveDrag,
    setLiveDrag,
    limitNotice,
  };
}

/** World-space highlight boxes rendered inside canvas-world so they scale/pan natively. */
export function CanvasAnnotationMarkers({ notes, draft, liveDrag, hoveredId, editingId, viewport }: {
  notes: readonly CanvasNote[];
  draft: DraftTarget | null;
  liveDrag: CanvasRegionDraft | null;
  hoveredId: string | null;
  editingId: string | null;
  viewport: Viewport;
}) {
  const inv = 1 / viewport.zoom;
  const draftBox = liveDrag ?? (draft ? (draft.kind === "box" ? { kind: "box" as const, x: draft.world.x, y: draft.world.y, w: draft.world.w ?? 1, h: draft.world.h ?? 1 } : { kind: "point" as const, x: draft.world.x, y: draft.world.y }) : null);

  return (
    <>
      {notes.map((item, idx) => {
        const active = hoveredId === item.id || editingId === item.id;
        const isBox = item.kind === "box" && item.world.w && item.world.h;
        return (
          <div
            key={item.id}
            data-testid={`canvas-annotation-marker-${idx + 1}`}
            className="pointer-events-none absolute z-30 origin-top-left"
            style={{ left: item.world.x, top: item.world.y }}
          >
            {isBox && (
              <div
                className={cn(
                  "pointer-events-none absolute rounded-row border-2 transition-colors duration-over",
                  active
                    ? "border-white bg-brand/24 shadow-[0_0_0_1px_rgba(9,9,10,0.8),0_8px_24px_rgba(9,9,10,0.4)]"
                    : "border-paper/90 bg-brand/14 shadow-[0_0_0_1px_rgba(9,9,10,0.65)]",
                )}
                style={{
                  width: item.world.w,
                  height: item.world.h,
                  borderWidth: Math.max(1.5, 2 * inv),
                }}
              />
            )}
          </div>
        );
      })}

      {draftBox && (
        <div
          data-testid="canvas-annotation-draft"
          className="pointer-events-none absolute z-30 origin-top-left"
          style={{ left: draftBox.x, top: draftBox.y }}
        >
          {draftBox.kind === "box" ? (
            <div
              className="absolute rounded-row border-2 border-paper bg-brand/18 shadow-[0_0_0_1px_rgba(9,9,10,0.75),0_10px_28px_rgba(9,9,10,0.38)]"
              style={{
                width: draftBox.w,
                height: draftBox.h,
                borderWidth: Math.max(1.5, 2 * inv),
              }}
            />
          ) : (
            <div
              className="absolute -top-2 -left-2 size-4 rounded-control border-2 border-paper bg-brand shadow-lg"
              style={{ transform: `scale(${inv})` }}
            />
          )}
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{ transform: `scale(${inv})` }}
          >
            <span className="inline-flex -translate-y-7 items-center rounded-control bg-gray-950/90 px-2 py-0.5 text-xs font-medium whitespace-nowrap text-white tabular-nums inner-rim">
              {draftBox.kind === "box" ? `${Math.round(draftBox.w)} × ${Math.round(draftBox.h)}` : "Note"}
            </span>
          </div>
        </div>
      )}
    </>
  );
}

/** Screen-space drag capture surface, clickable numbered pins (above the capture layer), top mode banner, and inline popover. */
export function CanvasAnnotationOverlay({
  armed,
  spaceDown,
  notes,
  hoveredId,
  popover,
  limitNotice,
  viewport,
  size,
  host,
  onLiveDrag,
  onCommitArea,
  onChangeText,
  onSave,
  onClosePopover,
  onEditNote,
  onHoverNote,
  onDeleteNote,
  onSubmitAll,
  onDone,
}: {
  armed: boolean;
  spaceDown: boolean;
  notes: readonly CanvasNote[];
  hoveredId: string | null;
  popover: PopoverState | null;
  limitNotice: boolean;
  viewport: Viewport;
  size: Size;
  host: RefObject<HTMLElement | null>;
  onLiveDrag: (area: CanvasRegionDraft | null) => void;
  onCommitArea: (area: CanvasRegionDraft) => void;
  onChangeText: (text: string) => void;
  onSave: (andSubmit?: boolean) => void;
  onClosePopover: () => void;
  onEditNote: (id: string) => void;
  onHoverNote: (id: string | null) => void;
  onDeleteNote: (id: string) => void;
  onSubmitAll: () => void;
  onDone: () => void;
}) {
  const drag = useRef<{ pointerId: number; pointerType: string; sx: number; sy: number; wx: number; wy: number; moved: boolean } | null>(null);
  const activeTouches = useRef(new Set<number>());
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const hadPopover = useRef(false);
  const popoverKey = popover
    ? popover.mode === "edit"
      ? `edit:${popover.noteId}`
      : `new:${popover.target.world.x}:${popover.target.world.y}:${popover.target.world.w ?? 0}:${popover.target.world.h ?? 0}`
    : null;

  // Cancel any in-progress drag if armed/spaceDown/popover changes (e.g. Space-pan mid-drag)
  useEffect(() => {
    if (!armed || spaceDown || popoverKey) {
      if (drag.current) {
        drag.current = null;
        onLiveDrag(null);
      }
    }
  }, [armed, spaceDown, popoverKey, onLiveDrag]);

  // Track active touches so a second finger cancels any touch drag without starting a new one
  useEffect(() => {
    const onTouchDown = (e: globalThis.PointerEvent) => {
      if (e.pointerType !== "touch") return;
      activeTouches.current.add(e.pointerId);
      if (activeTouches.current.size > 1 && drag.current?.pointerType === "touch") {
        drag.current = null;
        onLiveDrag(null);
      }
    };
    const onTouchEnd = (e: globalThis.PointerEvent) => {
      if (e.pointerType === "touch") activeTouches.current.delete(e.pointerId);
    };
    return on(
      [window, "pointerdown", onTouchDown as EventListener, true],
      [window, "pointerup", onTouchEnd as EventListener, true],
      [window, "pointercancel", onTouchEnd as EventListener, true],
    );
  }, [onLiveDrag]);

  // Focus input only when popover opens/switches (never on every text keystroke) and restore focus on close
  useEffect(() => {
    if (popoverKey) {
      if (!hadPopover.current) {
        const active = document.activeElement;
        prevFocusRef.current = active instanceof HTMLElement ? active : null;
        hadPopover.current = true;
      }
      const raf = requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(el.value.length, el.value.length);
      });
      return () => cancelAnimationFrame(raf);
    }
    if (hadPopover.current) {
      hadPopover.current = false;
      const ret = prevFocusRef.current;
      prevFocusRef.current = null;
      const target = ret?.isConnected ? ret : host.current;
      target?.focus({ preventScroll: true });
    }
  }, [popoverKey, host]);

  const toWorldPt = (e: ReactPointerEvent) => {
    const r = host.current?.getBoundingClientRect();
    const lx = r ? e.clientX - r.left : e.clientX;
    const ly = r ? e.clientY - r.top : e.clientY;
    return screenToWorld(viewport, { x: lx, y: ly });
  };

  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || spaceDown || popover || drag.current) return;
    if (e.pointerType === "touch" && activeTouches.current.size > 1) return;
    e.stopPropagation();
    e.preventDefault();
    const w = toWorldPt(e);
    drag.current = { pointerId: e.pointerId, pointerType: e.pointerType, sx: e.clientX, sy: e.clientY, wx: w.x, wy: w.y, moved: false };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6) return;
    d.moved = true;
    const w = toWorldPt(e);
    onLiveDrag({
      kind: "box",
      x: Math.min(d.wx, w.x),
      y: Math.min(d.wy, w.y),
      w: Math.max(2, Math.abs(w.x - d.wx)),
      h: Math.max(2, Math.abs(w.y - d.wy)),
    });
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    onLiveDrag(null);
    if (!commit) return;
    const w = toWorldPt(e);
    if (!d.moved) {
      onCommitArea({ kind: "point", x: w.x, y: w.y });
      return;
    }
    onCommitArea({
      kind: "box",
      x: Math.min(d.wx, w.x),
      y: Math.min(d.wy, w.y),
      w: Math.max(2, Math.abs(w.x - d.wx)),
      h: Math.max(2, Math.abs(w.y - d.wy)),
    });
  };

  const addAtCenter = () => {
    const c = screenToWorld(viewport, { x: size.width / 2, y: size.height / 2 });
    onCommitArea({ kind: "point", x: c.x, y: c.y });
  };

  const editingId = popover?.mode === "edit" ? popover.noteId : null;

  // Compute viewport-clamped screen position for the inline note popover
  const popPos = (() => {
    if (!popover) return null;
    const popW = Math.min(320, Math.max(240, size.width - 24));
    const popH = 180;
    const anchorWX = popover.target.world.x + (popover.target.world.w ?? 0);
    const anchorWY = popover.target.world.y;
    const sx = anchorWX * viewport.zoom + viewport.x + 12;
    const sy = anchorWY * viewport.zoom + viewport.y;
    const altLeft = popover.target.world.x * viewport.zoom + viewport.x - popW - 12;
    const rawLeft = sx + popW <= size.width - 12 ? sx : altLeft >= 12 ? altLeft : size.width - popW - 12;
    const left = Math.max(12, Math.min(size.width - popW - 12, Math.round(rawLeft)));
    const top = Math.max(64, Math.min(size.height - popH - 96, Math.round(sy)));
    return { left, top, width: popW };
  })();

  const popoverNumber = popover
    ? popover.mode === "edit"
      ? notes.findIndex((n) => n.id === popover.noteId) + 1
      : notes.length + 1
    : 0;

  return (
    <>
      {armed && !spaceDown && !popover && (
        <div
          data-testid="canvas-annotate-surface"
          aria-label="Drag any area or click on the canvas to leave a note"
          className="absolute inset-0 z-[24] cursor-crosshair touch-none"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={(e) => finishDrag(e, true)}
          onPointerCancel={(e) => finishDrag(e, false)}
          onLostPointerCapture={(e) => finishDrag(e, false)}
        />
      )}

      {/* Interactive numbered pin buttons sit ABOVE the capture surface so pins stay clickable even while armed */}
      {notes.map((item, idx) => {
        const sx = item.world.x * viewport.zoom + viewport.x;
        const sy = item.world.y * viewport.zoom + viewport.y;
        if (sx < -40 || sy < -40 || sx > size.width + 40 || sy > size.height + 40) return null;
        const active = hoveredId === item.id || editingId === item.id;
        return (
          <div
            key={item.id}
            data-hotkey-boundary=""
            className="pointer-events-auto absolute z-[26]"
            style={{ left: Math.round(sx), top: Math.round(sy) }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <Tooltip label={`#${idx + 1} · ${item.note}`}>
              <Button
                type="button"
                size="sm"
                variant={active ? "primary" : "secondary"}
                data-testid={`canvas-annotation-pin-${idx + 1}`}
                aria-label={`Edit note ${idx + 1}: ${item.note}`}
                onPointerEnter={() => onHoverNote(item.id)}
                onPointerLeave={() => onHoverNote(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditNote(item.id);
                }}
                className={cn(
                  "h-6 min-w-6 -translate-x-1/2 -translate-y-1/2 gap-1 px-1.5 text-xs font-semibold tabular-nums shadow-lg",
                  active && "ring-2 ring-white/50",
                )}
              >
                <span>{idx + 1}</span>
              </Button>
            </Tooltip>
          </div>
        );
      })}

      {armed && (
        <div
          data-testid="canvas-annotate-banner"
          data-hotkey-boundary=""
          onPointerDown={(e) => e.stopPropagation()}
          className={cn(
            FLOAT,
            "pointer-events-auto absolute top-3 left-1/2 z-[35] flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 rounded-control px-3 py-1.5 text-xs text-white",
          )}
        >
          <MessageSquarePlus className="size-3.5 shrink-0 text-white" aria-hidden />
          <span className="truncate text-gray-200" role="status" aria-live="polite">
            {limitNotice
              ? `Reached ${CANVAS_ANNOTATIONS_MAX} notes — submit or remove one to add more`
              : notes.length === 0
                ? "Click or drag any area to leave a note"
                : `${notes.length} ${notes.length === 1 ? "note" : "notes"} logged · drag to add more`}
          </span>
          {notes.length < CANVAS_ANNOTATIONS_MAX && !popover && (
            <Button
              size="sm"
              variant="quiet"
              icon={Plus}
              data-testid="canvas-annotate-at-center"
              onClick={addAtCenter}
              className="shrink-0"
            >
              Add note
            </Button>
          )}
          {notes.length > 0 && (
            <Button
              size="sm"
              variant="primary"
              icon={Send}
              data-testid="canvas-annotate-submit"
              onClick={onSubmitAll}
              className="shrink-0"
            >
              Send {notes.length}
            </Button>
          )}
          <Button
            size="sm"
            variant="quiet"
            data-testid="canvas-annotate-done"
            onClick={onDone}
            className="shrink-0"
          >
            Done
          </Button>
        </div>
      )}

      {popover && popPos && (
        <div
          role="dialog"
          aria-label={`Canvas note ${popoverNumber}`}
          data-testid="canvas-annotate-popover"
          data-hotkey-boundary=""
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          style={{ left: popPos.left, top: popPos.top, width: popPos.width }}
          className={cn(FLOAT, "pointer-events-auto absolute z-[45] flex flex-col gap-2 rounded-panel p-3 text-white shadow-2xl")}
        >
          <div className="flex items-center gap-2">
            <span className="grid size-5 shrink-0 place-items-center rounded-control bg-paper text-xs font-semibold text-black tabular-nums">
              {popoverNumber}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-gray-200">
              {popover.target.targetLabel}
            </span>
            <IconButton label="Cancel note" icon={X} onClick={onClosePopover} data-testid="canvas-annotate-cancel" />
          </div>

          <textarea
            ref={inputRef}
            rows={2}
            maxLength={CANVAS_NOTE_MAX}
            value={popover.text}
            onChange={(e) => onChangeText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClosePopover();
                return;
              }
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onSave(true);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSave(false);
              }
            }}
            placeholder="What should change here?"
            aria-label="Note for this canvas region"
            data-testid="canvas-annotate-input"
            className="max-h-32 w-full resize-none rounded-card bg-page/75 px-3 py-2 text-sm leading-snug text-white placeholder:text-gray-500 inner-rim outline-none focus-visible:ring-2 focus-visible:ring-white/35"
          />

          <div className="flex items-center justify-between gap-2">
            {popover.mode === "edit" ? (
              <Button
                size="sm"
                variant="quiet"
                icon={Trash2}
                data-testid="canvas-annotate-delete"
                onClick={() => onDeleteNote(popover.noteId)}
                className="text-destructive"
              >
                Remove
              </Button>
            ) : (
              <span className="text-xs text-gray-400">
                Enter to log · ⌘↵ to send
              </span>
            )}
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="primary"
                icon={Check}
                disabled={!popover.text.trim()}
                data-testid="canvas-annotate-save"
                onClick={() => onSave(false)}
              >
                {popover.mode === "edit" ? "Save" : "Add note"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
