"use client";
import { motion, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { StashItem } from "@stash/schema";
import { creditLine } from "./credit";
import { useFocusTrap } from "./focus-trap";
import { ItemDetail } from "./ItemDetail";
import type { BoardCard } from "./types";

export { creditLine, sourceHost } from "./credit";
const ITEM_OPEN_SPRING = { type: "spring", stiffness: 607, damping: 49.3 } as const;

export function ItemModal({ item, boards }: { item: StashItem; boards: BoardCard[] }) {
  const router = useRouter(), ref = useRef<HTMLDivElement>(null), reduce = useReducedMotion(), closing = useRef(false);
  useFocusTrap(ref);
  const shown = useMemo(() => ({ ...item, rights: { ...item.rights, attribution: creditLine(item.rights.attribution, item.provenance.sourceUrl) } }), [item]);

  useEffect(() => {
    const scrollY = window.scrollY, html = document.documentElement, prev = html.style.overflow;
    html.style.overflow = "hidden";
    return () => { html.style.overflow = prev; if (Math.abs(window.scrollY - scrollY) > 1) window.scrollTo({ top: scrollY }); };
  }, []);

  const close = useCallback(() => { if (!closing.current) { closing.current = true; router.back(); } }, [router]);

  return (
    <motion.div ref={ref} role="dialog" aria-modal="true" aria-label={`Save details: ${item.title || "Untitled item"}`} tabIndex={-1} data-testid="item-modal" data-scroll-container className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-page outline-none" initial={reduce ? false : { opacity: 0, scale: 0.96, y: 24 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={ITEM_OPEN_SPRING}>
      <ItemDetail item={shown} boards={boards} mode="modal" onClose={close} />
    </motion.div>
  );
}
