"use client";
import { appPath, type ToolResultItem } from "@stash/schema";
import { AnimatePresence, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import type { ResultCardItem } from "./ResultCard";
import { ResultCards } from "./ResultCards";
import { useHydrateSaved, useSaved } from "./saved";
import { SavePicker } from "./SavePicker";

export interface ResultCardActions {
  place?: (item: ResultCardItem) => Promise<void> | void;
  hover?: (item: ResultCardItem | null) => void;
}
export const ResultCardActionsContext = createContext<ResultCardActions>({});

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try { return useRouter(); } catch { return null; }
}

export function useThreadActions() {
  const { place, hover } = useContext(ResultCardActionsContext);
  const reduced = !!useReducedMotion();
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState<{ ids: string[]; label: string } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const pick = (ids: string[], label: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPicking((p) => (p && p.ids.join() === ids.join() ? null : { ids, label }));
  };
  const closePicker = () => {
    setPicking(null);
    (opener.current?.closest<HTMLElement>('[role="gridcell"]') ?? opener.current)?.focus();
  };
  const placeItems = place ? async (items: readonly ResultCardItem[]) => {
    setError(null);
    for (const item of items) {
      try { await place(item); }
      catch (e) { setError(`Could not place ${item.title || "the item"}: ${e instanceof Error ? e.message : String(e)}`); return; }
    }
  } : undefined;
  const feedback = (
    <>
      <AnimatePresence initial={false}>{picking && <SavePicker key={picking.ids.join()} itemIds={picking.ids} label={picking.label} reduced={reduced} onClose={closePicker} />}</AnimatePresence>
      {error && <p role="status" data-testid="agent-result-error" className="text-xs text-destructive">{error}</p>}
    </>
  );
  return { placeItems, pick, hover, reduced, feedback };
}

export function ToolResultCards({ items, label }: { items: readonly ToolResultItem[]; label: string }) {
  const { placeItems, pick, hover, reduced, feedback } = useThreadActions();
  const router = useOptionalRouter();
  const open = (item: ResultCardItem) => {
    const href = appPath(`/i/${encodeURIComponent(item.itemId)}`);
    if (router) router.push(href, { scroll: false }); else window.location.assign(href);
  };
  const saved = useSaved();
  useHydrateSaved(items.map((it) => it.itemId));
  const savedIds = useMemo(() => new Set(items.filter((it) => saved.has(it.itemId)).map((it) => it.itemId)), [items, saved]);
  return (
    <div className="flex flex-col gap-1.5">
      <ResultCards items={items} reduced={reduced} label={label} onPlace={placeItems ? (item) => void placeItems([item]) : undefined} onOpen={open} onHover={hover}
        onPlaceAll={placeItems && items.length > 1 ? placeItems : undefined} onSave={(item) => pick([item.itemId], item.title || "the item")}
        onSaveAll={items.length > 1 ? (all) => pick(all.map((it) => it.itemId), `${all.length} items`) : undefined} savedIds={savedIds} />
      {feedback}
    </div>
  );
}
