"use client";
import { appPath } from "@stash/schema";
/**
 * Result-card actions for the thread (slice 1Y; dock.md §4, §8). The dock hosts provide them: the canvas places on its
 * own doc (a `local-user` op) and outlines a card's nodes on hover; the library places through placeOnCanvas. Part
 * reads them here, so DockShell does not carry them. Save opens the board picker under the cards (slice 2G). Open is the same everywhere: the item route `/i/<id>` (the library's
 * modal), like a grid tile; Save is the same everywhere too. Without a provider the cards show with Open and Save.
 */
import { AnimatePresence, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import type { ToolResultItem } from "@stash/schema";
import { ResultCards } from "./ResultCards";
import type { ResultCardItem } from "./ResultCard";
import { SavePicker } from "./SavePicker";
import { useHydrateSaved, useSaved } from "./saved";

export interface ResultCardActions {
  /** Place the item; a rejection shows its message under the cards. */
  place?: (item: ResultCardItem) => Promise<void> | void;
  /** Hover or focus in (the item) and out (null). */
  hover?: (item: ResultCardItem | null) => void;
}

export const ResultCardActionsContext = createContext<ResultCardActions>({});

/**
 * The app router, or null outside one (genui's ItemGrid inside another slice's panel test or an embed). useRouter
 * reads a context and then throws when it is empty, so the hook order is the same either way.
 */
function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

/** The cards under one tool line. */
export function ToolResultCards({ items, label }: { items: readonly ToolResultItem[]; label: string }) {
  const { place, hover } = useContext(ResultCardActionsContext);
  const router = useOptionalRouter();
  const open = (item: ResultCardItem) => {
    const href = `/i/${encodeURIComponent(item.itemId)}`;
    if (router) router.push(appPath(href), { scroll: false });
    else window.location.assign(appPath(href));
  };
  const reduced = !!useReducedMotion();
  const [error, setError] = useState<string | null>(null);
  // Save (slice 2G): one card or all of them, through the board picker under the cards.
  const [picking, setPicking] = useState<{ ids: string[]; label: string } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const saved = useSaved();
  useHydrateSaved(items.map((it) => it.itemId));
  const savedIds = useMemo(() => new Set(items.filter((it) => saved.has(it.itemId)).map((it) => it.itemId)), [items, saved]);
  const pick = (ids: string[], label: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPicking((p) => (p && p.ids.join() === ids.join() ? null : { ids, label }));
  };
  const closePicker = () => {
    setPicking(null);
    // Back to the card (its buttons are not tab stops) or the Save to board link.
    const back = opener.current?.closest<HTMLElement>('[role="gridcell"]') ?? opener.current;
    back?.focus();
  };
  const onPlace = place
    ? async (item: ResultCardItem) => {
        try {
          setError(null);
          await place(item);
        } catch (e) {
          setError(`Could not place ${item.title || "the item"}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    : undefined;
  // Place all: one after another, stopping at the first failure (its message shows under the cards).
  const onPlaceAll =
    place && items.length > 1
      ? async (all: readonly ResultCardItem[]) => {
          setError(null);
          for (const item of all) {
            try {
              await place(item);
            } catch (e) {
              setError(`Could not place ${item.title || "the item"}: ${e instanceof Error ? e.message : String(e)}`);
              return;
            }
          }
        }
      : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <ResultCards
        items={items}
        reduced={reduced}
        label={label}
        onPlace={onPlace}
        onOpen={open}
        onHover={hover}
        onPlaceAll={onPlaceAll ? (all) => void onPlaceAll(all) : undefined}
        onSave={(item) => pick([item.itemId], item.title || "the item")}
        onSaveAll={items.length > 1 ? (all) => pick(all.map((it) => it.itemId), `${all.length} items`) : undefined}
        savedIds={savedIds}
      />
      <AnimatePresence initial={false}>{picking ? <SavePicker key={picking.ids.join()} itemIds={picking.ids} label={picking.label} reduced={reduced} onClose={closePicker} /> : null}</AnimatePresence>
      {error ? (
        <p role="status" data-testid="agent-result-error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
