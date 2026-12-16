"use client";
/**
 * Result cards in the thread (owner: Agent-B; dock.md §4, §12 item 12): a full-width 3-column grid of ResultCard (no
 * void beside fixed 112px cards; review design/1d WARN 15) that is one roving-tabindex grid. Arrows move, Home/End jump, Enter opens, P places. Cards land with opacity, y 8 and scale .98
 * (220ms EO, 40ms stagger, max 6); under reduced motion opacity only. "Place all" and "Save to board" sit under it.
 */
import { motion } from "motion/react";
import { Collection, NumberBadge } from "./collection";
import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { cardMotion, motionProps } from "../dock/motion";
import { ResultCard, type ResultCardItem } from "./ResultCard";

export interface ResultCardsProps {
  items: readonly ResultCardItem[];
  reduced: boolean;
  onPlace?: (item: ResultCardItem) => void;
  onOpen?: (item: ResultCardItem) => void;
  onSave?: (item: ResultCardItem) => void;
  onHover?: (item: ResultCardItem | null) => void;
  onPlaceAll?: (items: readonly ResultCardItem[]) => void;
  onSaveAll?: (items: readonly ResultCardItem[]) => void;
  /** Item ids saved to a board in this tab (slice 2G). */
  savedIds?: ReadonlySet<string>;
  label?: string;
}

/** On a touch screen a grid narrower than this drops to two columns, so each card's action row fits (wave 2 BLOCK 2). */
export const TWO_COLUMNS_BELOW = 380;
export const columnsFor = (width: number, coarse: boolean) => (coarse && width > 0 && width < TWO_COLUMNS_BELOW ? 2 : 3);

/** Column count for a result grid, set before paint so a touch grid never shows a 3-column frame first. */
export function useResultColumns(ref: RefObject<HTMLElement | null>, dep: unknown): number {
  const [cols, setCols] = useState(3);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const coarse = !!window.matchMedia?.("(pointer: coarse)").matches;
    // A narrow viewport also uses 44px actions with a mouse. Leave the top of the thumb clear for the badge.
    const update = () => setCols(columnsFor(el.clientWidth, coarse || !!window.matchMedia?.("(max-width: 639px)").matches));
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [ref, dep]);
  return cols;
}

export function ResultCards({ items, reduced, onPlace, onOpen, onSave, onHover, onPlaceAll, onSaveAll, savedIds, label = "Results" }: ResultCardsProps) {
  const collection = useContext(Collection);
  const [active, setActive] = useState(0);
  const cells = useRef<(HTMLElement | null)[]>([]);
  const grid = useRef<HTMLDivElement>(null);
  const hasItems = items.length > 0;
  const cols = useResultColumns(grid, hasItems);
  const move = (to: number) => {
    const i = Math.max(0, Math.min(items.length - 1, to));
    setActive(i);
    cells.current[i]?.focus();
  };
  const onKey = (i: number) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    const item = items[i]!;
    const go: Record<string, number> = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols, Home: 0, End: items.length - 1 };
    if (e.key in go) {
      e.preventDefault();
      move(go[e.key]!);
    } else if (e.key === "Enter" && onOpen) {
      e.preventDefault();
      onOpen(item);
    } else if ((e.key === "p" || e.key === "P") && onPlace) {
      e.preventDefault();
      onPlace(item);
    }
  };
  if (!items.length) return null;
  const rows = Math.ceil(items.length / cols);
  return (
    <div data-testid="agent-result-cards" className="flex flex-col gap-2">
      <div ref={grid} role="grid" aria-label={label} aria-rowcount={rows} className="flex flex-col gap-2">
        {Array.from({ length: rows }, (_, r) => (
          <div role="row" key={r} className={cols === 2 ? "grid grid-cols-2 gap-2" : "grid grid-cols-3 gap-2"}>
            {items.slice(r * cols, r * cols + cols).map((item, c) => {
              const i = r * cols + c;
              return (
                <motion.div key={item.itemId} className="min-w-0" {...motionProps(cardMotion(reduced, i))}>
                  <ResultCard
                    ref={(el) => {
                      cells.current[i] = el;
                    }}
                    item={item}
                    badge={<NumberBadge reference={collection?.references?.byItem.get(item.itemId)} />}
                    tabIndex={i === active ? 0 : -1}
                    onFocus={() => setActive(i)}
                    onKeyDown={onKey(i)}
                    onPlace={onPlace}
                    onOpen={onOpen}
                    onSave={onSave}
                    saved={!!savedIds?.has(item.itemId)}
                    onHover={onHover}
                  />
                </motion.div>
              );
            })}
          </div>
        ))}
      </div>
      {onPlaceAll || onSaveAll ? (
        <p className="flex gap-3 text-xs">
          {onPlaceAll ? (
            <button type="button" data-testid="agent-result-place-all" onClick={() => onPlaceAll(items)} className="text-gray-300 hover:text-white max-sm:min-h-11 max-sm:px-1">
              Place all
            </button>
          ) : null}
          {onSaveAll ? (
            <button type="button" data-testid="agent-result-save-all" aria-haspopup="dialog" onClick={() => onSaveAll(items)} className="text-gray-300 hover:text-white max-sm:min-h-11 max-sm:px-1">
              Save to board
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
