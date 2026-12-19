"use client";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { DIRECTION_REFS_MAX } from "@stash/schema";
import { Loader2, X } from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { CLOSE, REDUCED, RISE } from "@/agent-ui/dock/motion";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { DirectionBlock, preloadDirectionRenderer } from "@/genui/lib/direction/DirectionBlock";
import { DIRECTION_REFS_MIN } from "@/genui/lib/direction/source";
import { inspoApi, type DirectionAnswer } from "./client";
import { ComponentSearch, componentQueryFor } from "./ComponentSearch";

export function selectedItemIds(nodes: readonly { id: string; itemId: string }[], selectedNodeIds: readonly string[]): string[] {
  const byNode = new Map(nodes.map((n) => [n.id, n.itemId]));
  return [...new Set(selectedNodeIds.flatMap((id) => (byNode.has(id) ? [byNode.get(id)!] : [])))];
}

const material = "bg-[rgb(21_21_21/.86)] backdrop-blur-[24px] shadow-[inset_0_1px_0_rgb(255_255_255/.06),0_0_0_1px_rgb(255_255_255/.07),0_12px_40px_-12px_rgb(0_0_0/.7)] motion-reduce:backdrop-blur-none";
const chip = "pointer-events-auto inline-flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-800 disabled:opacity-60 max-sm:h-11";
export const cardMotion = (reduced: boolean) => reduced
  ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0, transition: REDUCED }, transition: REDUCED }
  : { initial: { opacity: 0, y: 12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: 8, transition: CLOSE }, transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };

export function GetDirection({ itemIds, leftInset = 0, phoneLeft = 8 }: { itemIds: readonly string[]; leftInset?: number; phoneLeft?: number }) {
  const capabilities = useAgentCapabilities(), reduced = useReducedMotion() ?? false, body = useEdgeFadeY<HTMLDivElement>(), inFlight = useRef(false);
  const [open, setOpen] = useState<DirectionAnswer | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<{ ids: string; message: string } | null>(null);
  const fits = itemIds.length >= DIRECTION_REFS_MIN && itemIds.length <= DIRECTION_REFS_MAX, selection = itemIds.join(",");

  const get = async () => {
    if (!fits || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { const [answer] = await Promise.all([inspoApi.direction(itemIds), preloadDirectionRenderer()]); setOpen(answer); }
    catch (e) { setError({ ids: selection, message: e instanceof Error ? e.message : "Could not build a direction." }); }
    finally { inFlight.current = false; setBusy(false); }
  };

  return (
    <div data-testid="inspo-direction" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} style={{ "--dir-left": `${leftInset + 16}px`, "--dir-phone-left": `${phoneLeft}px` } as CSSProperties} className="pointer-events-none fixed top-[72px] left-(--dir-left) z-40 flex w-[380px] flex-col items-start gap-2 max-sm:right-2 max-sm:left-(--dir-phone-left) max-sm:top-16 max-sm:w-auto">
      {!open && fits && <button type="button" data-testid="inspo-get-direction" className={`${chip} ${material}`} disabled={busy} onClick={() => void get()}>{busy && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />}Get direction · {itemIds.length}</button>}
      {!open && error?.ids === selection && <p role="alert" className={`pointer-events-auto rounded-xl px-3 py-2 text-xs text-destructive ${material}`}>{error.message}</p>}
      <AnimatePresence>
        {open && (
          <motion.aside key={open.source} role="dialog" aria-modal="false" aria-label="Design direction" data-testid="inspo-direction-card" className={`pointer-events-auto absolute top-0 left-0 flex max-h-[calc(100dvh-220px)] w-full flex-col overflow-hidden rounded-[20px] ${material} max-sm:max-h-[calc(54dvh-80px)]`} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(null); } }} {...cardMotion(reduced)}>
            <button type="button" data-testid="inspo-direction-close" aria-label="Close direction" className="absolute top-3 right-3 z-10 grid size-7 place-items-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-800 hover:text-white max-sm:size-11" onClick={() => setOpen(null)}><X className="size-4" aria-hidden /></button>
            <div ref={body.ref} data-direction-scroll style={fadeMaskY(body.fade)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
              <div className="[&_header]:pr-8 max-sm:[&_header]:pr-12"><DirectionBlock source={open.source} /></div>
              {capabilities.agent && <div className="mt-4"><ComponentSearch initialQuery={componentQueryFor(open.direction.structure)} /></div>}
            </div>
          </motion.aside>
        )}
      </AnimatePresence>
    </div>
  );
}
