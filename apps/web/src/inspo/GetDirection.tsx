"use client";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { DIRECTION_REFS_MAX } from "@stash/schema";
import { X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { CLOSE, REDUCED, RISE } from "@/agent-ui/dock/motion";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { DirectionBlock, preloadDirectionRenderer } from "@/genui/lib/direction/DirectionBlock";
import { DIRECTION_REFS_MIN } from "@/genui/lib/direction/source";
import { Button, IconButton, Surface } from "@/ui";
import { inspoApi, type DirectionAnswer } from "./client";
import { ComponentSearch, componentQueryFor } from "./ComponentSearch";

export function selectedItemIds(nodes: readonly { id: string; itemId: string }[], selectedNodeIds: readonly string[]): string[] {
  const byNode = new Map(nodes.map((n) => [n.id, n.itemId]));
  return [...new Set(selectedNodeIds.flatMap((id) => (byNode.has(id) ? [byNode.get(id)!] : [])))];
}

export const cardMotion = (reduced: boolean) => reduced
  ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0, transition: REDUCED }, transition: REDUCED }
  : { initial: { opacity: 0, y: 12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: 8, transition: CLOSE }, transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };

export function GetDirection({ itemIds, leftInset = 0, phoneLeft = 8 }: { itemIds: readonly string[]; leftInset?: number; phoneLeft?: number }) {
  const capabilities = useAgentCapabilities(), reduced = useReducedMotion() ?? false, body = useEdgeFadeY<HTMLDivElement>(), inFlight = useRef(false);
  const [open, setOpen] = useState<DirectionAnswer | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<{ ids: string; message: string } | null>(null);
  const fits = itemIds.length >= DIRECTION_REFS_MIN && itemIds.length <= DIRECTION_REFS_MAX, selection = itemIds.join(",");

  const root = useRef<HTMLDivElement>(null), chip = useRef<HTMLButtonElement>(null), closer = useRef<HTMLButtonElement>(null), shown = useRef(open);
  // The chip and the card replace each other. Move focus along unless the user has left.
  useEffect(() => {
    if (shown.current === open) return;
    shown.current = open;
    const active = document.activeElement;
    if (!active || active === document.body || root.current?.contains(active)) (open ? closer : chip).current?.focus({ preventScroll: true });
  }, [open]);

  const get = async () => {
    if (!fits || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { const [answer] = await Promise.all([inspoApi.direction(itemIds), preloadDirectionRenderer()]); setOpen(answer); }
    catch (e) { setError({ ids: selection, message: e instanceof Error ? e.message : "Could not build a direction." }); }
    finally { inFlight.current = false; setBusy(false); }
  };

  return (
    <div ref={root} data-testid="inspo-direction" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} style={{ "--dir-left": `${leftInset + 16}px`, "--dir-phone-left": `${phoneLeft}px` } as CSSProperties} className="pointer-events-none fixed top-[72px] left-(--dir-left) z-40 flex w-[380px] flex-col items-start gap-2 max-sm:right-2 max-sm:left-(--dir-phone-left) max-sm:top-16 max-sm:w-auto">
      {!open && fits && <Button ref={chip} variant="secondary" data-testid="inspo-get-direction" className="pointer-events-auto" disabled={busy} busy={busy} onClick={() => void get()}>Get direction · {itemIds.length}</Button>}
      {!open && error?.ids === selection && <Surface role="alert" className="pointer-events-auto rounded-row px-3 py-2 text-sm text-destructive">{error.message}</Surface>}
      <AnimatePresence>
        {open && (
          <motion.aside key={open.source} role="dialog" aria-modal="false" aria-label="Design direction" data-testid="inspo-direction-card" className="pointer-events-auto absolute top-0 left-0 flex max-h-[calc(100dvh-220px)] w-full flex-col overflow-hidden rounded-card bg-surface inner-rim max-sm:max-h-[calc(54dvh-80px)]" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(null); } }} {...cardMotion(reduced)}>
            <IconButton ref={closer} label="Close direction" icon={X} data-testid="inspo-direction-close" className="absolute top-2 right-2 z-10" onClick={() => setOpen(null)} />
            <div ref={body.ref} data-direction-scroll style={fadeMaskY(body.fade)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
              <div className="[&_header]:pr-10 max-sm:[&_header]:pr-12"><DirectionBlock source={open.source} /></div>
              {capabilities.agent && <div className="mt-4"><ComponentSearch initialQuery={componentQueryFor(open.direction.structure)} /></div>}
            </div>
          </motion.aside>
        )}
      </AnimatePresence>
    </div>
  );
}
