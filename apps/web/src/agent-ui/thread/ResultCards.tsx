"use client";
import { motion } from "motion/react";
import { useContext, useRef, useState, type KeyboardEvent } from "react";
import { Button, MediaGrid } from "@/ui";
import { cardMotion, motionProps } from "../dock/motion";
import { Collection, NumberBadge } from "./collection";
import { ResultCard, type ResultCardItem } from "./ResultCard";

interface ResultCardsProps { items: readonly ResultCardItem[]; reduced: boolean; onPlace?: (item: ResultCardItem) => void; onOpen?: (item: ResultCardItem) => void; onSave?: (item: ResultCardItem) => void; onHover?: (item: ResultCardItem | null) => void; onPlaceAll?: (items: readonly ResultCardItem[]) => void; onSaveAll?: (items: readonly ResultCardItem[]) => void; savedIds?: ReadonlySet<string>; label?: string; }
export const RESULT_COLUMNS = 2;

export function ResultCards({ items, reduced, onPlace, onOpen, onSave, onHover, onPlaceAll, onSaveAll, savedIds, label = "Results" }: ResultCardsProps) {
  const collection = useContext(Collection), [active, setActive] = useState(0), cells = useRef<(HTMLElement | null)[]>([]);
  const cols = RESULT_COLUMNS;
  const onKey = (i: number) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    const go: Record<string, number> = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols, Home: 0, End: items.length - 1 };
    if (e.key in go) { e.preventDefault(); const next = Math.max(0, Math.min(items.length - 1, go[e.key]!)); setActive(next); cells.current[next]?.focus(); }
    else if (e.key === "Enter" && onOpen) { e.preventDefault(); onOpen(items[i]!); }
    else if ((e.key === "p" || e.key === "P") && onPlace) { e.preventDefault(); onPlace(items[i]!); }
  };
  if (!items.length) return null;
  const rows = Math.ceil(items.length / cols);
  return (
    <div data-testid="agent-result-cards" className="flex flex-col gap-stack">
      <div role="grid" aria-label={label} aria-rowcount={rows} className="flex flex-col gap-stack">
        {Array.from({ length: rows }, (_, r) => (
          <MediaGrid role="row" key={r}>
            {items.slice(r * cols, r * cols + cols).map((item, c) => {
              const i = r * cols + c;
              return (
                <motion.div key={item.itemId} className="min-w-0" {...motionProps(cardMotion(reduced, i))}>
                  <ResultCard ref={(el) => { cells.current[i] = el; }} item={item} badge={<NumberBadge reference={collection?.references?.byItem.get(item.itemId)} />}
                    tabIndex={i === active ? 0 : -1} onFocus={() => setActive(i)} onKeyDown={onKey(i)} onPlace={onPlace} onOpen={onOpen} onSave={onSave} saved={!!savedIds?.has(item.itemId)} onHover={onHover} />
                </motion.div>
              );
            })}
          </MediaGrid>
        ))}
      </div>
      {(onPlaceAll || onSaveAll) && (
        <p className="-ml-3 flex gap-3 text-xs">
          {onPlaceAll && <Button size="sm" variant="quiet" data-testid="agent-result-place-all" onClick={() => onPlaceAll(items)}>Place all</Button>}
          {onSaveAll && <Button size="sm" variant="quiet" data-testid="agent-result-save-all" aria-haspopup="dialog" onClick={() => onSaveAll(items)}>Save to board</Button>}
        </p>
      )}
    </div>
  );
}
