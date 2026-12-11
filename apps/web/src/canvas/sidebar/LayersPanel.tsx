"use client";
/**
 * The sidebar's Layers tab (W2-4a; rename and reorder W2-4b). One list of buttons built once per doc snapshot
 * (buildLayerRows): no row subscribes to the doc, and a row re-renders only when its own fields, its selection or its
 * edit state change. A click selects the node and brings it into view through the host's focusNodes. Arrow keys, Home
 * and End move between rows (one row is in the tab order).
 *
 * W2-4b: double-click, F2 or Enter renames inline (Space picks); `]` / `[` (Cmd/Ctrl for front / back) and a drag
 * reorder among siblings; Cmd/Ctrl+Z on a row undoes the canvas. Writes go through `edit.run` (the host's step: one
 * undo step, its notice on a refusal). Nothing here changes the selection or the view.
 */
import { EyeOff, Folder, Frame, GripVertical, Image as ImageIcon, ListChecks, Lock, PenLine, RectangleHorizontal, Shapes, Type } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { cn } from "@/lib/cn";
import { arrangeRefusal, blockReason, commitRename, editStart, moveAmong, NAME_MAX, renameRefusal, renameValue, siblingsOf, type EditStart } from "./layer-edit";
import type { LayerKind, LayerRow } from "./layer-tree";

const ICON: Record<LayerKind, typeof Frame> = { frame: Frame, text: Type, layer: ImageIcon, shape: Shapes, swatch: Shapes, card: RectangleHorizontal, "canvas-card": ListChecks, section: Folder };
const KIND_LABEL: Record<LayerKind, string> = { frame: "Frame", text: "Text", layer: "Image layer", shape: "Shape", swatch: "Swatch", card: "Card", "canvas-card": "Card", section: "Section" };

/** Inspector layer row look (DESIGN.md, Maker layer patterns): 32px, r10, 13px, gray-900 when selected; 44px in the sheet. */
const ROW =
  "flex w-full min-w-0 cursor-default items-center gap-2 rounded-[10px] pr-2 text-left text-[13px] outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))]";
const SIDE = "grid size-11 shrink-0 place-items-center rounded-[10px] text-[#737373] outline-none hover:text-white focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))]";

const indent = (depth: number) => ({ paddingLeft: 8 + depth * 14 });
/** A press that moves less than this is a click, not a drag. */
const DRAG_START = 4;

/** What the host lends the panel for writes (stable: built once per doc). */
export interface LayerEdit {
  doc: Y.Doc;
  /** The host's step(): one undo step, the notice `${what}: ${message}` when `fn` throws. */
  run: (what: string, fn: () => void) => void;
  undo: (dir: "undo" | "redo") => void;
}

interface RowActions {
  pick: (id: string) => void;
  startEdit: (id: string) => void;
  /** `focus`: Enter returns focus to the row; a blur (Tab, a click elsewhere) leaves it where it went (fix W6). */
  commit: (id: string, draft: string, start: string, focus: boolean) => void;
  cancel: (id: string, focus: boolean) => void;
  press: (id: string, e: ReactPointerEvent, handle: boolean) => void;
}

/**
 * The inline name field. Its draft is its own (a remote change never resets it); an IME composition never commits (a
 * blur while composing cancels); a draft still equal to its starting value writes nothing (fix W6).
 */
function RenameField({ row, rows, actions }: { row: LayerRow; rows: readonly LayerRow[]; actions: RowActions }) {
  const [start] = useState(row.name);
  const [draft, setDraft] = useState(start);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const ended = useRef(false);
  /** A blur waits one microtask: a remote reorder that moves this row in the DOM blurs it, and is refocused below. */
  const blurred = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el || ended.current || document.activeElement === el) return;
    if (blurred.current && (!document.activeElement || document.activeElement === document.body)) {
      blurred.current = false;
      el.focus({ preventScroll: true });
    }
  }, [rows]);
  const end = (fn: () => void) => {
    if (ended.current) return;
    ended.current = true;
    fn();
  };
  return (
    <input
      ref={input}
      data-testid={`canvas-layer-rename-${row.id}`}
      aria-label={`Rename ${KIND_LABEL[row.kind].toLowerCase()} ${row.name}`}
      value={draft}
      maxLength={NAME_MAX}
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onCompositionStart={() => (composing.current = true)}
      onCompositionEnd={() => (composing.current = false)}
      onKeyDown={(e) => {
        // The row list's keys (arrows, `[`, Enter, F2) are not for the field; Tab leaves it (and blur commits).
        if (e.key !== "Tab") e.stopPropagation();
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          end(() => actions.commit(row.id, draft, start, true));
        } else if (e.key === "Escape") {
          e.preventDefault();
          end(() => actions.cancel(row.id, true));
        }
      }}
      onBlur={() => {
        if (ended.current) return;
        blurred.current = true;
        queueMicrotask(() => {
          if (!blurred.current) return;
          blurred.current = false;
          if (composing.current) return end(() => actions.cancel(row.id, false));
          end(() => actions.commit(row.id, input.current?.value ?? draft, start, false));
        });
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="h-6 min-w-0 flex-1 rounded-[6px] bg-gray-950 px-1.5 text-[13px] text-foreground outline-none ring-1 ring-[rgb(var(--brand))]"
    />
  );
}

interface RowProps {
  row: LayerRow;
  selected: boolean;
  tabbable: boolean;
  editing: boolean;
  dragging: boolean;
  sheet: boolean;
  /** The host lent the panel its writes: without them no edit control shows (view only). */
  canEdit: boolean;
  /** Only the edited row reads the rows (to refocus after a remote move); others get null so they never re-render. */
  rows: readonly LayerRow[] | null;
  actions: RowActions;
}

const Row = memo(
  function Row({ row, selected, tabbable, editing, dragging, sheet, canEdit, rows, actions }: RowProps) {
    const Icon = ICON[row.kind];
    const height = sheet ? "h-11" : "h-8";
    const glyphs = (
      <>
        {row.detail ? <span className="shrink-0 text-[12px] text-[#737373]">{row.detail}</span> : null}
        {row.hidden ? <EyeOff className="size-3.5 shrink-0 text-[#737373]" aria-label="Hidden" /> : null}
        {row.locked ? <Lock className="size-3.5 shrink-0 text-[#737373]" aria-label="Locked" /> : null}
      </>
    );
    const icon = <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    if (!row.selectable)
      return (
        <li data-testid={`canvas-layer-row-${row.id}`} data-kind={row.kind} style={indent(row.depth)} className={cn(ROW, height, "font-medium text-foreground", row.hidden && "opacity-50")}>
          {icon}
          <span className="min-w-0 flex-1 truncate">{row.name}</span>
          {glyphs}
        </li>
      );
    return (
      <li className={cn("flex min-w-0 items-center", dragging && "opacity-50")}>
        {editing && rows ? (
          <div data-testid={`canvas-layer-row-${row.id}`} data-editing data-kind={row.kind} style={indent(row.depth)} className={cn(ROW, height, selected ? "bg-gray-900 text-foreground" : "text-muted-foreground", row.hidden && "opacity-50")}>
            {icon}
            <RenameField row={row} rows={rows} actions={actions} />
            {glyphs}
          </div>
        ) : (
          <button
            type="button"
            data-testid={`canvas-layer-row-${row.id}`}
            data-layer-id={row.id}
            data-kind={row.kind}
            aria-current={selected || undefined}
            aria-label={`${KIND_LABEL[row.kind]} ${row.name}${row.detail && row.kind === "frame" ? `, ${row.detail}` : ""}${row.hidden ? ", hidden" : ""}${row.locked ? ", locked" : ""}`}
            aria-keyshortcuts={canEdit ? "F2 Enter BracketRight BracketLeft" : undefined}
            title={canEdit ? blockReason(row) ?? undefined : undefined}
            tabIndex={tabbable ? 0 : -1}
            onClick={() => actions.pick(row.id)}
            onDoubleClick={canEdit ? () => actions.startEdit(row.id) : undefined}
            onPointerDown={canEdit ? (e) => actions.press(row.id, e, false) : undefined}
            style={indent(row.depth)}
            className={cn(ROW, height, selected ? "bg-gray-900 text-foreground" : "text-muted-foreground hover:bg-gray-900/60 hover:text-foreground", row.hidden && "opacity-50")}
          >
            {icon}
            <span className="min-w-0 flex-1 truncate">{row.name}</span>
            {glyphs}
          </button>
        )}
        {sheet && canEdit && !editing ? (
          <>
            <button type="button" tabIndex={-1} data-testid={`canvas-layer-rename-button-${row.id}`} aria-label={`Rename ${row.name}`} title="Rename" onClick={() => actions.startEdit(row.id)} className={SIDE}>
              <PenLine className="size-4" aria-hidden />
            </button>
            <span data-testid={`canvas-layer-handle-${row.id}`} aria-hidden onPointerDown={(e) => actions.press(row.id, e, true)} className={cn(SIDE, "touch-none")}>
              <GripVertical className="size-4" aria-hidden />
            </span>
          </>
        ) : null}
      </li>
    );
  },
  (a, b) =>
    a.selected === b.selected && a.tabbable === b.tabbable && a.editing === b.editing && a.dragging === b.dragging && a.sheet === b.sheet && a.canEdit === b.canEdit && a.rows === b.rows && a.actions === b.actions && sameRow(a.row, b.row),
);

const sameRow = (a: LayerRow, b: LayerRow) =>
  a === b ||
  (a.id === b.id &&
    a.name === b.name &&
    a.detail === b.detail &&
    a.depth === b.depth &&
    a.kind === b.kind &&
    a.hidden === b.hidden &&
    a.locked === b.locked &&
    a.selectable === b.selectable &&
    a.parentId === b.parentId &&
    a.band === b.band &&
    a.custom === b.custom &&
    a.resetName === b.resetName &&
    a.renameBlock === b.renameBlock);

interface Drag {
  id: string;
  /** The source's container at the press: a release applies only while the source is still there (fix W1). */
  parentId: string | null;
  pointerId: number;
  y0: number;
  /** The pressed element: it holds the pointer capture once the drag starts. */
  el: Element | null;
  started: boolean;
  /** Escape or a lock refusal: nothing more happens, but the release still swallows the click it makes. */
  cancelled: boolean;
  /** Where the line is: before or after a sibling row, by id (not a numeric slot, fix W1), or null. */
  target: { id: string; side: "before" | "after" } | null;
}

/** The part of the list on screen: the list's box cut by every scrolling or clipping ancestor (fix W2). */
function visibleRect(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  let { left, top, right, bottom } = r;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX === "visible" && o.overflowY === "visible") continue;
    const q = p.getBoundingClientRect();
    left = Math.max(left, q.left);
    top = Math.max(top, q.top);
    right = Math.min(right, q.right);
    bottom = Math.min(bottom, q.bottom);
  }
  return { left, top, right, bottom };
}

/** Memoised (review W4): a pan or any host render with the same rows, selection and callbacks skips the list. */
export const LayersPanel = memo(function LayersPanel({
  rows,
  selected,
  onPick,
  edit = null,
  sheet = false,
}: {
  rows: readonly LayerRow[];
  selected: readonly string[];
  onPick: (id: string) => void;
  edit?: LayerEdit | null;
  sheet?: boolean;
}) {
  const list = useRef<HTMLUListElement>(null);
  const sel = useMemo(() => new Set(selected), [selected]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const editRef = useRef(edit);
  editRef.current = edit;
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const [editing, setEditing] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [line, setLine] = useState<{ top: number; left: number } | null>(null);
  const drag = useRef<Drag | null>(null);
  const swallowClick = useRef(false);
  /** What the open edit was opened on (fix B2). */
  const started = useRef<EditStart | null>(null);
  /** The row to focus after the next render (a commit, a cancel, a move or an undo); "" = any row, else the tab. */
  const focusAfter = useRef<string | null>(null);
  const tabbableId = rows.find((r) => r.selectable && sel.has(r.id))?.id ?? rows.find((r) => r.selectable)?.id ?? null;

  const rowButton = (id: string) => list.current?.querySelector<HTMLButtonElement>(`button[data-layer-id="${CSS.escape(id)}"]`) ?? null;
  const tabEl = useRef<HTMLElement | null>(null);
  const focusRow = (id: string) => {
    const el =
      (id && rowButton(id)) ||
      list.current?.querySelector<HTMLButtonElement>('button[data-layer-id][tabindex="0"]') ||
      list.current?.querySelector<HTMLButtonElement>("button[data-layer-id]") ||
      // No row left (the last one was deleted during a rename): the Layers tab.
      tabEl.current?.closest('[data-testid="canvas-sidebar"]')?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    el?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const id = focusAfter.current;
    if (id === null) return;
    focusAfter.current = null;
    focusRow(id);
  });
  // A peer deleted the row being renamed: the edit ends, no write, and focus goes to a row (not the page body).
  useEffect(() => {
    if (editing && !byId.has(editing)) {
      setEditing(null);
      started.current = null;
      const at = document.activeElement;
      if (!at || at === document.body || !at.isConnected) focusAfter.current = tabbableId ?? "";
    }
  }, [byId, editing, tabbableId]);

  /** Move a row to `want` among its siblings (front-most first): one step() with the canvas's refusal for a lock. */
  const moveRow = useCallback((row: LayerRow, want: number) => {
    const e = editRef.current;
    if (!e) return;
    const sibs = siblingsOf(rowsRef.current, row);
    const at = sibs.findIndex((r) => r.id === row.id);
    focusAfter.current = row.id;
    const refused = arrangeRefusal(row);
    if (refused)
      return e.run("Arrange", () => {
        throw new Error(refused);
      });
    if (at < 0 || want < 0 || want >= sibs.length || want === at) return;
    e.run("Arrange", () => moveAmong(e.doc, row, sibs.map((r) => r.id), want));
  }, []);

  const actions = useMemo<RowActions>(
    () => ({
      pick: (id) => {
        if (swallowClick.current) return void (swallowClick.current = false);
        pickRef.current(id);
      },
      startEdit: (id) => {
        const row = byIdRef.current.get(id);
        const e = editRef.current;
        if (!row || !e) return;
        const refused = renameRefusal(row);
        if (refused)
          return e.run("Rename", () => {
            throw new Error(refused);
          });
        started.current = editStart(e.doc, id);
        if (started.current) setEditing(id);
      },
      commit: (id, draft, start, focus) => {
        const row = byIdRef.current.get(id);
        const e = editRef.current;
        const from = started.current;
        started.current = null;
        setEditing((cur) => (cur === id ? null : cur));
        if (focus) focusAfter.current = id;
        const name = row ? renameValue(row, draft, start) : null;
        if (e && from?.id === id && row && name !== null) e.run("Rename", () => commitRename(e.doc, from, row.name, name));
      },
      cancel: (id, focus) => {
        started.current = null;
        setEditing((cur) => (cur === id ? null : cur));
        if (focus) focusAfter.current = id;
      },
      press: (id, e, handle) => {
        // One press at a time (fix W2): a second pointer while one is held does nothing.
        if (drag.current || e.button !== 0 || (!handle && e.pointerType === "touch") || !editRef.current) return;
        const row = byIdRef.current.get(id);
        if (!row) return;
        drag.current = { id, parentId: row.parentId, pointerId: e.pointerId, y0: e.clientY, el: e.currentTarget, started: false, cancelled: false, target: null };
      },
    }),
    [],
  );

  /** The line for a target, from the live rows, or null when the target or the source is no longer where it was. */
  const lineFor = useCallback((d: Drag, t: NonNullable<Drag["target"]>): { top: number; left: number } | null => {
    const ul = list.current;
    const row = byIdRef.current.get(d.id);
    if (!ul || !row || row.parentId !== d.parentId) return null;
    const all = rowsRef.current;
    const sibs = siblingsOf(all, row);
    const i = sibs.findIndex((r) => r.id === t.id);
    if (i < 0) return null;
    const slot = i + (t.side === "after" ? 1 : 0);
    const u = ul.getBoundingClientRect();
    let top: number;
    if (slot < sibs.length) top = (rowButton(sibs[slot]!.id)?.getBoundingClientRect().top ?? u.top) - u.top;
    else {
      // After the last sibling and everything under it (a frame's layers).
      const last = sibs[sibs.length - 1]!;
      let end = all.indexOf(last);
      while (end + 1 < all.length && all[end + 1]!.depth > last.depth) end++;
      const el = ul.querySelector<HTMLElement>(`[data-testid="canvas-layer-row-${CSS.escape(all[end]!.id)}"]`);
      top = (el?.getBoundingClientRect().bottom ?? u.bottom) - u.top;
    }
    return { top: top - 1, left: 16 + row.depth * 14 };
  }, []);

  // A remote change during a drag: the line follows its target row, or goes when the target or the source moved away.
  useLayoutEffect(() => {
    const d = drag.current;
    if (!d?.started || d.cancelled || !d.target) return;
    const at = lineFor(d, d.target);
    if (!at) d.target = null;
    setLine(at);
  }, [rows, lineFor]);

  // A drag: window listeners while a press is held; one insertion line, only between the dragged row's siblings.
  useEffect(() => {
    /** The target under the pointer: inside the list's visible part in X and Y, mapped up to a sibling. */
    const where = (x: number, y: number, d: Drag): Drag["target"] => {
      const ul = list.current;
      const row = byIdRef.current.get(d.id);
      if (!ul || !row || row.parentId !== d.parentId) return null;
      const v = visibleRect(ul);
      if (x < v.left || x >= v.right || y < v.top || y >= v.bottom) return null;
      const sibs = siblingsOf(rowsRef.current, row);
      let hit: LayerRow | null = null;
      let below = false;
      for (const el of ul.querySelectorAll<HTMLElement>("button[data-layer-id]")) {
        const b = el.getBoundingClientRect();
        if (y >= b.top && y < b.bottom) {
          hit = byIdRef.current.get(el.dataset.layerId!) ?? null;
          below = y >= b.top + b.height / 2;
          break;
        }
      }
      // A row from another container maps up to the sibling it sits under (a frame's layer: its frame's lower half).
      for (let up = hit; up && !sibs.includes(up); ) {
        below = true;
        up = up.parentId ? byIdRef.current.get(up.parentId) ?? null : null;
        hit = up;
      }
      return hit ? { id: hit.id, side: below ? "after" : "before" } : null;
    };
    /** The one way a drag ends (fix W2): pointer capture released, line cleared; a release arms the click swallow for one task only. */
    const finish = (d: Drag, release: boolean) => {
      if (d.el?.hasPointerCapture?.(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
      drag.current = null;
      setDragId(null);
      setLine(null);
      if (release && d.started) {
        swallowClick.current = true;
        setTimeout(() => (swallowClick.current = false), 0);
      }
    };
    const cancel = (d: Drag) => {
      d.cancelled = true;
      d.target = null;
      setDragId(null);
      setLine(null);
    };
    /** Apply a release at a target, checked against the live rows (fix W1): anything moved away cancels with no write. */
    const apply = (d: Drag, t: Drag["target"]) => {
      const row = byIdRef.current.get(d.id);
      if (!t || !row || row.parentId !== d.parentId || t.id === d.id) return;
      const sibs = siblingsOf(rowsRef.current, row);
      const ti = sibs.findIndex((r) => r.id === t.id);
      const at = sibs.findIndex((r) => r.id === row.id);
      if (ti < 0 || at < 0) return;
      const slot = ti + (t.side === "after" ? 1 : 0);
      const want = slot > at ? slot - 1 : slot;
      if (want !== at) moveRow(row, want);
    };
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId || d.cancelled) return;
      if (!d.started) {
        if (Math.abs(e.clientY - d.y0) < DRAG_START) return;
        d.started = true;
        const row = byIdRef.current.get(d.id);
        const refused = row ? arrangeRefusal(row) : null;
        if (!row || refused) {
          if (refused)
            editRef.current?.run("Arrange", () => {
              throw new Error(refused);
            });
          return cancel(d);
        }
        if (d.el?.setPointerCapture) {
          try {
            d.el.setPointerCapture(d.pointerId);
          } catch {
            // A pointer the browser no longer tracks: the window listeners still see it.
          }
        }
        setDragId(d.id);
      }
      e.preventDefault();
      d.target = where(e.clientX, e.clientY, d);
      setLine(d.target ? lineFor(d, d.target) : null);
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const live = e.type === "pointerup" && d.started && !d.cancelled;
      finish(d, e.type === "pointerup");
      // The release point decides (the line may be stale): outside the list, or nothing there, moves nothing.
      if (live) apply(d, where(e.clientX, e.clientY, d));
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      const d = drag.current;
      if (e.key !== "Escape" || !d?.started || d.cancelled) return;
      e.preventDefault();
      e.stopPropagation();
      cancel(d);
    };
    const onBlur = () => drag.current && finish(drag.current, false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
      if (drag.current) finish(drag.current, false);
    };
  }, [moveRow, lineFor]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button[data-layer-id]") ?? [])];
    const focused = buttons.find((b) => b === document.activeElement) ?? null;
    const row = focused ? byId.get(focused.dataset.layerId!) : undefined;
    const mod = e.metaKey || e.ctrlKey;
    if (row && edit && !e.altKey && !(e.nativeEvent.isComposing || e.keyCode === 229)) {
      if ((e.key === "F2" || e.key === "Enter") && !mod && !e.shiftKey) {
        e.preventDefault();
        return actions.startEdit(row.id);
      }
      if ((e.key === "]" || e.key === "[") && !e.shiftKey) {
        e.preventDefault();
        const sibs = siblingsOf(rows, row);
        const at = sibs.findIndex((r) => r.id === row.id);
        const want = e.key === "]" ? (mod ? 0 : at - 1) : mod ? sibs.length - 1 : at + 1;
        return moveRow(row, want);
      }
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        focusAfter.current = row.id;
        return edit.undo(e.shiftKey ? "redo" : "undo");
      }
    }
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(e.key)) return;
    if (!buttons.length) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
    buttons[next]?.focus();
  };
  if (!rows.length)
    return (
      <p ref={(el) => void (tabEl.current = el)} data-testid="canvas-layers-empty" className="px-4 py-6 text-center text-sm text-[#737373]">
        Nothing on this canvas yet. Frames, their layers and cards show here.
      </p>
    );
  return (
    <ul ref={(el) => void ((list.current = el), el && (tabEl.current = el))} aria-label="Layers" data-testid="canvas-layers" onKeyDown={onKeyDown} className="relative flex flex-col px-2 py-2">
      {rows.map((r) => (
        <Row
          key={r.id}
          row={r}
          selected={sel.has(r.id)}
          tabbable={r.id === tabbableId}
          editing={r.id === editing}
          dragging={r.id === dragId}
          sheet={sheet}
          canEdit={!!edit}
          rows={r.id === editing ? rows : null}
          actions={actions}
        />
      ))}
      {line ? (
        <li aria-hidden data-testid="canvas-layers-drop-line" className="pointer-events-none absolute right-2 h-0.5 rounded-full bg-[rgb(var(--brand))]" style={{ top: line.top, left: line.left }} />
      ) : null}
    </ul>
  );
});
