"use client";
/**
 * Item as a URL-driven modal over the grid (owner: A). Opens with Savee's item-open spring
 * (stiffness 607, damping 49.3), traps focus, closes on Esc / back chevron with router.back(), and keeps
 * the grid's scroll position: scroll is locked with overflow hidden (no fixed-body hack) and restored on close.
 */
import { motion, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { StashItem } from "@stash/schema";
import { useFocusTrap } from "./focus-trap";
import { ItemDetail } from "./ItemDetail";
import type { BoardCard } from "./types";

import { creditLine } from "./credit";

export { creditLine, sourceHost } from "./credit";

export const ITEM_OPEN_SPRING = { type: "spring", stiffness: 607, damping: 49.3 } as const;

export function ItemModal({ item, boards }: { item: StashItem; boards: BoardCard[] }) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const closing = useRef(false);
  useFocusTrap(ref);
  const shown = useMemo(
    () => ({ ...item, rights: { ...item.rights, attribution: creditLine(item.rights.attribution, item.provenance.sourceUrl) } }),
    [item],
  );

  useEffect(() => {
    const scrollY = window.scrollY;
    const html = document.documentElement;
    const prev = html.style.overflow;
    html.style.overflow = "hidden";
    return () => {
      html.style.overflow = prev;
      if (Math.abs(window.scrollY - scrollY) > 1) window.scrollTo({ top: scrollY });
    };
  }, []);

  const close = useCallback(() => {
    if (closing.current) return; // one owner, one back()
    closing.current = true;
    router.back();
  }, [router]);

  return (
    <motion.div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`Save details: ${item.title || "Untitled item"}`}
      tabIndex={-1}
      data-testid="item-modal"
      data-scroll-container
      className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-page outline-none"
      initial={reduce ? false : { opacity: 0, scale: 0.96, y: 24 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={ITEM_OPEN_SPRING}
    >
      <ItemDetail item={shown} boards={boards} mode="modal" onClose={close} />
    </motion.div>
  );
}
