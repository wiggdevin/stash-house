"use client";
import { motion } from "motion/react";
import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { cardMotion, motionProps } from "../dock/motion";
import { Collection, NumberBadge } from "./collection";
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
  savedIds?: ReadonlySet<string>;
  label?: string;
}

export const TWO_COLUMNS_BELOW = 380;
export const columnsFor = (width: number, coarse: boolean) => (coarse && width > 0 && width < TWO_COLUMNS_BELOW ? 2 : 3);

export function useResultColumns(ref: RefObject<HTMLElement | null>, dep: unknown): number {
  const [cols, setCols] = useState(3);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const coarse = !!window.matchMedia?.("(pointer: coarse)").matches;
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
  const cells = useRef<(HTMLElement | null)[]>([]), grid = useRef<HTMLDivElement>(null);
  const cols = useResultColumns(grid, items.length > 0);
  const move = (to: number) => { const i = Math.max(0, Math.min(items.length - 1, to)); setActive(i); cells.current[i]?.focus(); };
  const onKey = (i: number) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    const go: Record<string, number> = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols, Home: 0, End: items.length - 1 };
    if (e.key in go) { e.preventDefault(); move(go[e.key]!); }
    else if (e.key === "Enter" && onOpen) { e.preventDefault(); onOpen(items[i]!); }
    else if ((e.key === "p" || e.key === "P") && onPlace) { e.preventDefault(); onPlace(items[i]!); }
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
                  <ResultCard ref={(el) => { cells.current[i] = el; }} item={item} badge={<NumberBadge reference={collection?.references?.byItem.get(item.itemId)} />}
                    tabIndex={i === active ? 0 : -1} onFocus={() => setActive(i)} onKeyDown={onKey(i)}
                    onPlace={onPlace} onOpen={onOpen} onSave={onSave} saved={!!savedIds?.has(item.itemId)} onHover={onHover} />
                </motion.div>
              );
            })}
          </div>
        ))}
      </div>
      {(onPlaceAll || onSaveAll) && (
        <p className="flex gap-3 text-xs">
          {onPlaceAll && <button type="button" data-testid="agent-result-place-all" onClick={() => onPlaceAll(items)} className="text-gray-300 hover:text-white max-sm:min-h-11 max-sm:px-1">Place all</button>}
          {onSaveAll && <button type="button" data-testid="agent-result-save-all" aria-haspopup="dialog" onClick={() => onSaveAll(items)} className="text-gray-300 hover:text-white max-sm:min-h-11 max-sm:px-1">Save to board</button>}
        </p>
      )}
    </div>
  );
}
