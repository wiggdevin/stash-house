"use client";
/**
 * The sidebar's Layers tab (W2-4a; read only). One list of buttons built once per doc snapshot (buildLayerRows): no
 * row subscribes to the doc, and a row re-renders only when its own fields or its selection change. A click selects
 * the node and brings it into view through the host's focusNodes. Arrow keys, Home and End move between rows (one
 * row is in the tab order). Lock and hidden state show; rename, reorder, delete and drag are slice 4b.
 */
import { EyeOff, Folder, Frame, Image as ImageIcon, Lock, RectangleHorizontal, Shapes, Type } from "lucide-react";
import { memo, useMemo, useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";
import type { LayerKind, LayerRow } from "./layer-tree";

const ICON: Record<LayerKind, typeof Frame> = { frame: Frame, text: Type, layer: ImageIcon, shape: Shapes, swatch: Shapes, card: RectangleHorizontal, section: Folder };
const KIND_LABEL: Record<LayerKind, string> = { frame: "Frame", text: "Text", layer: "Image layer", shape: "Shape", swatch: "Swatch", card: "Card", section: "Section" };

/** Inspector layer row look (DESIGN.md, Maker layer patterns): 32px, r10, 13px, gray-900 when selected. */
const ROW =
  "flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-[10px] pr-2 text-left text-[13px] outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))]";

const indent = (depth: number) => ({ paddingLeft: 8 + depth * 14 });

const Row = memo(
  function Row({ row, selected, tabbable, onPick }: { row: LayerRow; selected: boolean; tabbable: boolean; onPick: (id: string) => void }) {
    const Icon = ICON[row.kind];
    const body = (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{row.name}</span>
        {row.detail ? <span className="shrink-0 text-[12px] text-[#737373]">{row.detail}</span> : null}
        {row.hidden ? <EyeOff className="size-3.5 shrink-0 text-[#737373]" aria-label="Hidden" /> : null}
        {row.locked ? <Lock className="size-3.5 shrink-0 text-[#737373]" aria-label="Locked" /> : null}
      </>
    );
    if (!row.selectable)
      return (
        <li data-testid={`canvas-layer-row-${row.id}`} data-kind={row.kind} style={indent(row.depth)} className={cn(ROW, "font-medium text-foreground", row.hidden && "opacity-50")}>
          {body}
        </li>
      );
    return (
      <li>
        <button
          type="button"
          data-testid={`canvas-layer-row-${row.id}`}
          data-layer-id={row.id}
          data-kind={row.kind}
          aria-current={selected || undefined}
          aria-label={`${KIND_LABEL[row.kind]} ${row.name}${row.detail && row.kind === "frame" ? `, ${row.detail}` : ""}${row.hidden ? ", hidden" : ""}${row.locked ? ", locked" : ""}`}
          tabIndex={tabbable ? 0 : -1}
          onClick={() => onPick(row.id)}
          style={indent(row.depth)}
          className={cn(ROW, selected ? "bg-gray-900 text-foreground" : "text-muted-foreground hover:bg-gray-900/60 hover:text-foreground", row.hidden && "opacity-50")}
        >
          {body}
        </button>
      </li>
    );
  },
  (a, b) => a.selected === b.selected && a.tabbable === b.tabbable && a.onPick === b.onPick && sameRow(a.row, b.row),
);

const sameRow = (a: LayerRow, b: LayerRow) =>
  a === b ||
  (a.id === b.id && a.name === b.name && a.detail === b.detail && a.depth === b.depth && a.kind === b.kind && a.hidden === b.hidden && a.locked === b.locked && a.selectable === b.selectable);

/** Memoised (review W4): a pan or any host render with the same rows, selection and pick callback skips the list. */
export const LayersPanel = memo(function LayersPanel({ rows, selected, onPick }: { rows: readonly LayerRow[]; selected: readonly string[]; onPick: (id: string) => void }) {
  const list = useRef<HTMLUListElement>(null);
  const sel = useMemo(() => new Set(selected), [selected]);
  const tabbableId = rows.find((r) => r.selectable && sel.has(r.id))?.id ?? rows.find((r) => r.selectable)?.id ?? null;
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button[data-layer-id]") ?? [])];
    if (!buttons.length) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
    buttons[next]?.focus();
  };
  if (!rows.length)
    return (
      <p data-testid="canvas-layers-empty" className="px-4 py-6 text-center text-sm text-[#737373]">
        Nothing on this canvas yet. Frames, their layers and cards show here.
      </p>
    );
  return (
    <ul ref={list} aria-label="Layers" data-testid="canvas-layers" onKeyDown={onKeyDown} className="flex flex-col px-2 py-2">
      {rows.map((r) => (
        <Row key={r.id} row={r} selected={sel.has(r.id)} tabbable={r.id === tabbableId} onPick={onPick} />
      ))}
    </ul>
  );
});
