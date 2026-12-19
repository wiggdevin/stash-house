"use client";
import { ChevronRight, EyeOff, Folder, Frame, GripVertical, Image as ImageIcon, Layers, ListChecks, Lock, PenLine, RectangleHorizontal, Shapes, Type } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { cn } from "@/lib/cn";
import { itemDragOver } from "@/maker-canvas/ItemDrop";
import { arrangeRefusal, blockReason, commitRename, editStart, moveAmong, NAME_MAX, renameRefusal, renameValue, siblingsOf, type EditStart } from "./layer-edit";
import type { LayerKind, LayerRow } from "./layer-tree";

const ICON: Record<LayerKind, typeof Frame> = { frame: Frame, text: Type, layer: ImageIcon, shape: Shapes, swatch: Shapes, card: RectangleHorizontal, "canvas-card": ListChecks, section: Folder };
const KIND_LABEL: Record<LayerKind, string> = { frame: "Frame", text: "Text", layer: "Image layer", shape: "Shape", swatch: "Swatch", card: "Card", "canvas-card": "Card", section: "Section" };
const ROW = "flex w-full min-w-0 cursor-default items-center gap-2 rounded-[10px] pr-2 text-left text-[13px] outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-300";
const SIDE = "grid size-11 shrink-0 place-items-center rounded-[10px] text-muted-foreground outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-300";
const LOOSE = ":loose";
const parent = (r: LayerRow) => r.parentId ?? (r.band === "card" || r.band === "canvas-card" ? LOOSE : null);
const ROW_KEYS: (keyof LayerRow)[] = ["id", "name", "detail", "depth", "kind", "hidden", "locked", "selectable", "parentId", "band", "custom", "resetName", "renameBlock"];
const sameRow = (a: LayerRow, b: LayerRow) => a === b || ROW_KEYS.every((k) => a[k] === b[k]);

export interface LayerEdit { doc: Y.Doc; run: (what: string, fn: () => void) => void; undo: (dir: "undo" | "redo") => void }

interface RowActions {
  toggle: (id: string) => void; pick: (id: string) => void; startEdit: (id: string) => void;
  commit: (id: string, draft: string, start: string, focus: boolean) => void;
  cancel: (id: string, focus: boolean) => void;
  press: (id: string, e: ReactPointerEvent, handle: boolean) => void;
}

function RenameField({ row, rows, actions }: { row: LayerRow; rows: readonly LayerRow[]; actions: RowActions }) {
  const [start] = useState(row.name);
  const [draft, setDraft] = useState(start);
  const input = useRef<HTMLInputElement>(null);
  const state = useRef({ composing: false, ended: false, blurred: false });
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (el && !state.current.ended && document.activeElement !== el && state.current.blurred && (!document.activeElement || document.activeElement === document.body)) {
      state.current.blurred = false;
      el.focus({ preventScroll: true });
    }
  }, [rows]);
  const end = (fn: () => void) => { if (!state.current.ended) { state.current.ended = true; fn(); } };
  return (
    <input
      ref={input} data-testid={`canvas-layer-rename-${row.id}`} aria-label={`Rename ${KIND_LABEL[row.kind].toLowerCase()} ${row.name}`}
      value={draft} maxLength={NAME_MAX} spellCheck={false} onChange={(e) => setDraft(e.target.value)}
      onCompositionStart={() => (state.current.composing = true)} onCompositionEnd={() => (state.current.composing = false)}
      onKeyDown={(e) => {
        if (e.key !== "Tab") e.stopPropagation();
        if (state.current.composing || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") { e.preventDefault(); end(() => actions.commit(row.id, draft, start, true)); }
        else if (e.key === "Escape") { e.preventDefault(); end(() => actions.cancel(row.id, true)); }
      }}
      onBlur={() => {
        if (state.current.ended) return;
        state.current.blurred = true;
        queueMicrotask(() => {
          if (!state.current.blurred) return;
          state.current.blurred = false;
          end(() => (state.current.composing ? actions.cancel(row.id, false) : actions.commit(row.id, input.current?.value ?? draft, start, false)));
        });
      }}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      className="h-6 max-sm:h-11 pointer-coarse:h-11 min-w-0 flex-1 rounded-[6px] bg-gray-950 px-1.5 text-[13px] text-foreground outline-none ring-2 ring-gray-400"
    />
  );
}

interface RowProps {
  count: number; collapsed: boolean; row: LayerRow; selected: boolean; tabbable: boolean;
  editing: boolean; dragging: boolean; sheet: boolean; canEdit: boolean;
  rows: readonly LayerRow[] | null; actions: RowActions;
}

const Row = memo(function Row({ row, count, collapsed, selected, tabbable, editing, dragging, sheet, canEdit, rows, actions }: RowProps) {
  const group = row.kind === "frame" || row.kind === "section";
  const loose = row.id === LOOSE;
  const depth = Math.min(row.depth, 5);
  const Mark = loose ? Layers : ICON[row.kind];
  const icon = <Mark className={cn("size-4 shrink-0", group ? "text-foreground" : "text-muted-foreground")} aria-hidden />;
  const rowClass = cn(ROW, sheet ? "h-11" : "h-8 pointer-coarse:h-11", group && "font-medium text-white", selected ? "bg-gray-800 text-white" : "hover:bg-white/[.06] hover:text-white", ((!group && !selected) || row.hidden) && "text-gray-400");
  const glyphs = (
    <>
      {group && <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">{!loose && `${row.detail ?? "Section"} · `}{count}</span>}
      {row.hidden && <EyeOff className="size-4 shrink-0 text-gray-400" aria-label="Hidden" />}
      {row.locked && <Lock className="size-4 shrink-0 text-gray-400" aria-label="Locked" />}
    </>
  );
  const label = <>{icon}<span className="min-w-0 flex-1 truncate">{row.name}</span>{glyphs}</>;
  return (
    <li
      data-hover-id={row.id} data-group={group ? row.kind : undefined}
      className={cn("flex min-w-0 items-center", dragging && "opacity-50", group && "mt-2 rounded-[10px] bg-gray-900 first:mt-0", row.kind === "section" && "mt-4 bg-transparent", !group && "border-l border-gray-800")}
      style={{ marginLeft: group ? depth * 14 : Math.max(0, depth - 1) * 14 + 16 }}
    >
      {!row.selectable ? (
        <button type="button" data-testid={loose ? "canvas-layer-loose" : `canvas-layer-row-${row.id}`} data-kind={row.kind} aria-expanded={count ? !collapsed : undefined} disabled={!count} onClick={() => actions.toggle(row.id)} className={cn(rowClass, "px-2 text-sm")}>
          {label}
          {count > 0 && <ChevronRight aria-hidden className={cn("size-4 text-muted-foreground", !collapsed && "rotate-90")} />}
        </button>
      ) : (
        <>
          {group && count > 0 && (
            <button type="button" aria-label={`${collapsed ? "Expand" : "Collapse"} ${row.name}`} aria-expanded={!collapsed} onClick={() => actions.toggle(row.id)} className={cn(SIDE, !sheet && "size-8 pointer-coarse:size-11", "hover:bg-white/[.06]")}>
              <ChevronRight className={cn("size-4 transition-transform duration-150 motion-reduce:transition-none", !collapsed && "rotate-90")} aria-hidden />
            </button>
          )}
          {editing && rows ? (
            <div data-testid={`canvas-layer-row-${row.id}`} data-editing data-kind={row.kind} className={cn(rowClass, "pl-2")}>{icon}<RenameField row={row} rows={rows} actions={actions} />{glyphs}</div>
          ) : (
            <button
              type="button" data-testid={`canvas-layer-row-${row.id}`} data-layer-id={row.id} data-kind={row.kind}
              aria-current={selected || undefined} tabIndex={tabbable ? 0 : -1}
              aria-label={`${KIND_LABEL[row.kind]} ${row.name}${row.detail && row.kind === "frame" ? `, ${row.detail}` : ""}${row.hidden ? ", hidden" : ""}${row.locked ? ", locked" : ""}`}
              aria-keyshortcuts={canEdit ? "F2 Enter BracketRight BracketLeft" : undefined} title={canEdit ? blockReason(row) ?? undefined : undefined}
              onClick={() => actions.pick(row.id)} onDoubleClick={canEdit ? () => actions.startEdit(row.id) : undefined} onPointerDown={canEdit ? (e) => actions.press(row.id, e, false) : undefined}
              className={cn(rowClass, "pl-2", group && count > 0 && "pl-0")}
            >
              {label}
            </button>
          )}
          {sheet && canEdit && !editing && (
            <>
              <button type="button" tabIndex={-1} data-testid={`canvas-layer-rename-button-${row.id}`} aria-label={`Rename ${row.name}`} title="Rename" onClick={() => actions.startEdit(row.id)} className={SIDE}><PenLine className="size-4" aria-hidden /></button>
              <span data-testid={`canvas-layer-handle-${row.id}`} aria-hidden onPointerDown={(e) => actions.press(row.id, e, true)} className={cn(SIDE, "touch-none")}><GripVertical className="size-4" aria-hidden /></span>
            </>
          )}
        </>
      )}
    </li>
  );
}, (a, b) => a.count === b.count && a.collapsed === b.collapsed && a.selected === b.selected && a.tabbable === b.tabbable && a.editing === b.editing && a.dragging === b.dragging && a.sheet === b.sheet && a.canEdit === b.canEdit && a.rows === b.rows && a.actions === b.actions && sameRow(a.row, b.row));

interface Drag {
  id: string; parentId: string | null; pointerId: number; x0: number; y0: number;
  el: Element | null; started: boolean; cancelled: boolean; target: { id: string; side: "before" | "after" } | null;
}

function visibleRect(el: HTMLElement) {
  let { left, top, right, bottom } = el.getBoundingClientRect();
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX === "visible" && o.overflowY === "visible") continue;
    const q = p.getBoundingClientRect();
    left = Math.max(left, q.left); top = Math.max(top, q.top); right = Math.min(right, q.right); bottom = Math.min(bottom, q.bottom);
  }
  return { left, top, right, bottom };
}

export const LayersPanel = memo(function LayersPanel({ rows, selected, onPick, onHover, edit = null, sheet = false }: {
  rows: readonly LayerRow[]; selected: readonly string[]; onPick: (id: string) => void;
  onHover?: (ids: string[]) => void; edit?: LayerEdit | null; sheet?: boolean;
}) {
  const list = useRef<HTMLUListElement>(null);
  const tabEl = useRef<HTMLElement | null>(null);
  const sel = useMemo(() => new Set(selected), [selected]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const [editing, setEditing] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [line, setLine] = useState<{ top: number; left: number } | null>(null);
  const drag = useRef<Drag | null>(null);
  const swallowClick = useRef(false);
  const started = useRef<EditStart | null>(null);
  const focusAfter = useRef<string | null>(null);
  const groups = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const r of rows) { const id = parent(r); if (id) (m.get(id) ?? (m.set(id, []), m.get(id)!)).push(r.id); }
    return m;
  }, [rows]);
  const [folds, setCollapsed] = useState<Set<string> | null>(null);
  const collapsed = useMemo(() => folds ?? new Set(rows.length > 60 ? rows.filter((r) => r.kind === "frame" && r.hasChildren).slice(1).map((r) => r.id) : []), [rows, folds]);
  const visible = useMemo(() => {
    const out: LayerRow[] = [];
    const hidden = new Set(collapsed);
    let loose = false;
    for (const r of rows) {
      const id = parent(r);
      if (r.kind === "section") loose = false;
      if (id === LOOSE && !loose) { loose = true; out.push({ ...r, id: LOOSE, name: "Loose items", kind: "section", band: "section", hidden: false, locked: false, selectable: false }); }
      if (id && hidden.has(id)) hidden.add(r.id);
      else out.push(loose && (r.band === "card" || r.band === "canvas-card") ? { ...r, depth: r.depth + 1 } : r);
    }
    return out;
  }, [rows, collapsed]);

  const live = useRef({ rows, byId, edit, onPick, collapsed, visible });
  live.current = { rows, byId, edit, onPick, collapsed, visible };
  const tabbableId = visible.find((r) => r.selectable && sel.has(r.id))?.id ?? visible.find((r) => r.selectable)?.id ?? null;
  const rowButton = (id: string) => list.current?.querySelector<HTMLButtonElement>(`button[data-layer-id="${CSS.escape(id)}"]`) ?? null;
  const refuse = (what: string, msg: string) => live.current.edit?.run(what, () => { throw new Error(msg); });

  const lastPaths = useRef(new Map<string, string[]>());
  const reveal = useRef<string | null>(null);
  useLayoutEffect(() => {
    const paths = new Map<string, string[]>();
    const next = new Set(collapsed);
    for (const id of selected) {
      if (!byId.has(id)) continue;
      const path: string[] = [];
      for (let r = byId.get(id); r; ) { const up = parent(r); if (!up) break; path.push(up); r = byId.get(up); }
      paths.set(id, path);
      const before = lastPaths.current.get(id);
      if (before && before.length === path.length && before.every((k, i) => k === path[i])) continue;
      for (const key of path) next.delete(key);
      reveal.current = id;
    }
    lastPaths.current = paths;
    if (next.size !== collapsed.size) return setCollapsed(next);
    if (reveal.current) rowButton(reveal.current)?.scrollIntoView?.({ block: "nearest" });
    reveal.current = null;
  }, [selected, byId, collapsed]);

  useEffect(() => () => onHover?.([]), [onHover]);
  useLayoutEffect(() => {
    const id = focusAfter.current;
    if (id === null) return;
    focusAfter.current = null;
    ((id && rowButton(id)) || list.current?.querySelector<HTMLButtonElement>('button[data-layer-id][tabindex="0"]') || list.current?.querySelector<HTMLButtonElement>("button[data-layer-id]") || tabEl.current?.closest('[data-testid="canvas-sidebar"]')?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!editing || byId.has(editing)) return;
    setEditing(null);
    started.current = null;
    if (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected) focusAfter.current = tabbableId ?? "";
  }, [byId, editing, tabbableId]);

  const moveRow = useCallback((row: LayerRow, want: number) => {
    const { edit: e, rows: all } = live.current;
    if (!e) return;
    const sibs = siblingsOf(all, row);
    const at = sibs.findIndex((r) => r.id === row.id);
    focusAfter.current = row.id;
    const refused = arrangeRefusal(row);
    if (refused) return refuse("Arrange", refused);
    if (at >= 0 && want >= 0 && want < sibs.length && want !== at) e.run("Arrange", () => moveAmong(e.doc, row, sibs.map((r) => r.id), want));
  }, []);

  const actions = useMemo<RowActions>(() => {
    const stopEdit = (id: string, focus: boolean) => { started.current = null; setEditing((c) => (c === id ? null : c)); if (focus) focusAfter.current = id; };
    return {
      toggle: (id) => setCollapsed((old) => { const next = new Set(old ?? live.current.collapsed); if (!next.delete(id)) next.add(id); return next; }),
      pick: (id) => (swallowClick.current ? void (swallowClick.current = false) : live.current.onPick(id)),
      startEdit: (id) => {
        const { byId: map, edit: e } = live.current;
        const row = map.get(id);
        if (!row || !e) return;
        const refused = renameRefusal(row);
        if (refused) return refuse("Rename", refused);
        started.current = editStart(e.doc, id);
        if (started.current) setEditing(id);
      },
      commit: (id, draft, start, focus) => {
        const { byId: map, edit: e } = live.current;
        const row = map.get(id);
        const from = started.current;
        stopEdit(id, focus);
        const name = row ? renameValue(row, draft, start) : null;
        if (e && from?.id === id && row && name !== null) e.run("Rename", () => commitRename(e.doc, from, row.name, name));
      },
      cancel: stopEdit,
      press: (id, e, handle) => {
        if (drag.current || e.button !== 0 || (!handle && e.pointerType === "touch") || !live.current.edit) return;
        const row = live.current.byId.get(id);
        if (row) drag.current = { id, parentId: row.parentId, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, el: e.currentTarget, started: false, cancelled: false, target: null };
      },
    };
  }, []);

  const lineFor = useCallback((d: Drag, t: NonNullable<Drag["target"]>): { top: number; left: number } | null => {
    const ul = list.current;
    const row = live.current.byId.get(d.id);
    if (!ul || !row || row.parentId !== d.parentId) return null;
    const all = live.current.visible;
    const sibs = siblingsOf(all, row);
    const i = sibs.findIndex((r) => r.id === t.id);
    if (i < 0) return null;
    const slot = i + (t.side === "after" ? 1 : 0);
    const u = ul.getBoundingClientRect();
    let top: number;
    if (slot < sibs.length) top = (rowButton(sibs[slot]!.id)?.getBoundingClientRect().top ?? u.top) - u.top;
    else {
      const last = sibs.at(-1)!;
      let end = all.indexOf(last);
      while (end + 1 < all.length && all[end + 1]!.depth > last.depth) end++;
      top = (ul.querySelector<HTMLElement>(`[data-testid="canvas-layer-row-${CSS.escape(all[end]!.id)}"]`)?.getBoundingClientRect().bottom ?? u.bottom) - u.top;
    }
    return { top: top - 1, left: 16 + row.depth * 14 };
  }, []);

  useLayoutEffect(() => {
    const d = drag.current;
    if (!d?.started || d.cancelled || !d.target) return;
    const at = lineFor(d, d.target);
    if (!at) d.target = null;
    setLine(at);
  }, [rows, lineFor]);

  useEffect(() => {
    const clearDrag = () => { setDragId(null); setLine(null); };
    const where = (x: number, y: number, d: Drag): Drag["target"] => {
      const ul = list.current;
      const row = live.current.byId.get(d.id);
      if (!ul || !row || row.parentId !== d.parentId) return null;
      const v = visibleRect(ul);
      if (x < v.left || x >= v.right || y < v.top || y >= v.bottom) return null;
      const sibs = siblingsOf(live.current.rows, row);
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("li[data-hover-id]");
      if (!el || !ul.contains(el)) return null;
      let hit = live.current.byId.get(el.dataset.hoverId!) ?? null;
      const b = (el.querySelector("[data-layer-id]") ?? el).getBoundingClientRect();
      let below = y >= b.top + b.height / 2;
      for (let up = hit; up && !sibs.includes(up); ) { below = true; up = up.parentId ? live.current.byId.get(up.parentId) ?? null : null; hit = up; }
      return hit ? { id: hit.id, side: below ? "after" : "before" } : null;
    };
    const finish = (d: Drag, release: boolean) => {
      if (d.el?.hasPointerCapture?.(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
      drag.current = null;
      clearDrag();
      if (release && d.started) { swallowClick.current = true; setTimeout(() => (swallowClick.current = false), 0); }
    };
    const cancel = (d: Drag) => { d.cancelled = true; d.target = null; clearDrag(); };
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId || d.cancelled) return;
      const row = live.current.byId.get(d.id);
      if (!d.started) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
        d.started = true;
        const refused = row ? arrangeRefusal(row) : null;
        if (!row || refused) { if (refused) refuse("Arrange", refused); return cancel(d); }
        try { d.el?.setPointerCapture?.(d.pointerId); } catch {}
        setDragId(d.id);
      }
      e.preventDefault();
      if (e.pointerType !== "touch" && (row?.kind === "card" || row?.kind === "layer")) itemDragOver(d.el, e);
      d.target = where(e.clientX, e.clientY, d);
      setLine(d.target ? lineFor(d, d.target) : null);
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const ok = e.type === "pointerup" && d.started && !d.cancelled;
      finish(d, e.type === "pointerup");
      if (!ok) return;
      const t = where(e.clientX, e.clientY, d);
      const row = live.current.byId.get(d.id);
      if (!t || !row || row.parentId !== d.parentId || t.id === d.id) return;
      const sibs = siblingsOf(live.current.rows, row);
      const [ti, at] = [sibs.findIndex((r) => r.id === t.id), sibs.findIndex((r) => r.id === row.id)];
      if (ti < 0 || at < 0) return;
      const slot = ti + (t.side === "after" ? 1 : 0);
      const want = slot > at ? slot - 1 : slot;
      if (want !== at) moveRow(row, want);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      const d = drag.current;
      if (e.key === "Escape" && d?.started && !d.cancelled) { e.preventDefault(); e.stopPropagation(); cancel(d); }
    };
    const bindings: [string, EventListener, boolean?][] = [["pointermove", onMove as EventListener], ["pointerup", onUp as EventListener], ["pointercancel", onUp as EventListener], ["keydown", onKey as EventListener, true], ["blur", () => drag.current && finish(drag.current, false)]];
    for (const [ev, fn, cap] of bindings) window.addEventListener(ev, fn, cap);
    return () => { for (const [ev, fn, cap] of bindings) window.removeEventListener(ev, fn, cap); if (drag.current) finish(drag.current, false); };
  }, [moveRow, lineFor]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button[data-layer-id]") ?? [])];
    const row = byId.get(buttons.find((b) => b === document.activeElement)?.dataset.layerId ?? "");
    const mod = e.metaKey || e.ctrlKey;
    if (row && edit && !e.altKey && !(e.nativeEvent.isComposing || e.keyCode === 229)) {
      if ((e.key === "F2" || e.key === "Enter") && !mod && !e.shiftKey) { e.preventDefault(); return actions.startEdit(row.id); }
      if ((e.key === "]" || e.key === "[") && !e.shiftKey) {
        e.preventDefault();
        const sibs = siblingsOf(rows, row);
        const at = sibs.findIndex((r) => r.id === row.id);
        return moveRow(row, e.key === "]" ? (mod ? 0 : at - 1) : mod ? sibs.length - 1 : at + 1);
      }
      if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); focusAfter.current = row.id; return edit.undo(e.shiftKey ? "redo" : "undo"); }
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || !buttons.length) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };

  if (!rows.length) {
    return <p ref={(el) => void (tabEl.current = el)} data-testid="canvas-layers-empty" className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing on this canvas yet. Frames, their layers and cards show here.</p>;
  }
  return (
    <ul
      ref={(el) => void ((list.current = el), el && (tabEl.current = el))}
      aria-label="Layers" data-testid="canvas-layers" onKeyDown={onKeyDown}
      onPointerOver={(e) => {
        if (!onHover || sheet || e.pointerType === "touch" || e.buttons) return;
        const li = (e.target as Element).closest<HTMLElement>("li[data-hover-id]");
        if (e.relatedTarget instanceof Node && li?.contains(e.relatedTarget)) return;
        const id = li?.dataset.hoverId;
        onHover(!id ? [] : id === LOOSE || byId.get(id)?.kind === "section" ? groups.get(id) ?? [] : [id]);
      }}
      onPointerLeave={() => onHover?.([])} onPointerDown={() => onHover?.([])}
      className="relative flex flex-col px-1 pb-2"
    >
      {visible.map((r) => (
        <Row key={r.id} row={r} collapsed={collapsed.has(r.id)} count={groups.get(r.id)?.length ?? 0} selected={sel.has(r.id)} tabbable={r.id === tabbableId} editing={r.id === editing} dragging={r.id === dragId} sheet={sheet} canEdit={!!edit} rows={r.id === editing ? rows : null} actions={actions} />
      ))}
      {line && <li aria-hidden data-testid="canvas-layers-drop-line" className="pointer-events-none absolute right-2 h-0.5 rounded-full bg-[rgb(var(--brand))]" style={{ top: line.top, left: line.left }} />}
    </ul>
  );
});
