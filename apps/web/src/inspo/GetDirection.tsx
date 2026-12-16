"use client";
/**
 * "Get direction" (inspo.md slice 5): with 2–5 references selected, one click builds a Direction on the server from
 * those references only and opens it in a floating card: palette, type specimen, structure and the references, with
 * Apply, plus a 21st.dev component search. The card stays open while the selection changes, so the person can then
 * select a frame and Apply; Esc (focus inside) or the close button closes it.
 *
 * Place: top left on wide screens, because the right slot belongs to the Inspector and the pinned dock (dock.md "one
 * right slot"), and selecting a frame to Apply opens the Inspector there. At ≤640px the card hangs below the sync
 * status pill (which paints over this layer) and the collapsed "Inspect" pill, and leaves the lower canvas free to tap
 * a frame; while the Inspector sheet is open the host hides the whole agent layer, card included. The open tray (left,
 * z-20) sits under it.
 *
 * Mount (integrator): inside the canvas's PanelCanvas provider, with the item ids of the selected item nodes in
 * selection order, e.g. in CanvasAgentLayer: <GetDirection itemIds={selectedItemIds(nodes, selectedNodeIds)} />.
 *
 * The card body scrolls under a fixed close button, with a 24px edge fade at each end that has more.
 *
 * Motion: the card rises 12px on the dock's RISE spring with a 120ms opacity fade, and leaves on CLOSE; under
 * reduced motion it fades only (REDUCED). Proof: docs/qa/design-companion/2e/.
 */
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

/** Item ids behind the selected nodes, in selection order, without repeats. */
export function selectedItemIds(nodes: readonly { id: string; itemId: string }[], selectedNodeIds: readonly string[]): string[] {
  const byNode = new Map(nodes.map((n) => [n.id, n.itemId]));
  return [...new Set(selectedNodeIds.flatMap((id) => (byNode.has(id) ? [byNode.get(id)!] : [])))];
}

/** Dock material (DESIGN.md "Dock v2"). */
const material =
  "bg-[rgb(21_21_21/.86)] backdrop-blur-[24px] shadow-[inset_0_1px_0_rgb(255_255_255/.06),0_0_0_1px_rgb(255_255_255/.07),0_12px_40px_-12px_rgb(0_0_0/.7)] motion-reduce:backdrop-blur-none";
const chip = "pointer-events-auto inline-flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-800 disabled:opacity-60 max-sm:h-11";

export function cardMotion(reduced: boolean) {
  if (reduced) return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0, transition: REDUCED }, transition: REDUCED };
  return {
    initial: { opacity: 0, y: 12 },
    animate: { opacity: 1, y: 0 },
    exit: { opacity: 0, y: 8, transition: CLOSE },
    transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } },
  };
}

export function GetDirection({
  itemIds,
  leftInset = 0,
  phoneLeft = 8,
}: {
  itemIds: readonly string[];
  /** Open tray width (px): the card sits 16px right of it on wide screens. */
  leftInset?: number;
  /** Phones: the card's left edge (px), right of the canvas's left rail; it still ends 8px from the right. */
  phoneLeft?: number;
}) {
  const capabilities=useAgentCapabilities();
  const reduced = useReducedMotion() ?? false;
  const [open, setOpen] = useState<DirectionAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  /** The last failure, with the selection it was for: it shows only while that selection is still the one shown. */
  const [error, setError] = useState<{ ids: string; message: string } | null>(null);
  const inFlight = useRef(false);
  const body = useEdgeFadeY<HTMLDivElement>();
  const fits = itemIds.length >= DIRECTION_REFS_MIN && itemIds.length <= DIRECTION_REFS_MAX;
  const selection = itemIds.join(",");

  const get = async () => {
    if (!fits || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      // The renderer chunk loads alongside the request, so the card opens at its full height (review design/2y WARN 9).
      const [answer] = await Promise.all([inspoApi.direction(itemIds), preloadDirectionRenderer()]);
      setOpen(answer);
    } catch (e) {
      setError({ ids: selection, message: e instanceof Error ? e.message : "Could not build a direction." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    // Like the dock and the toolbar: a press here is not a canvas press (it would clear the selection first), and keys
    // and wheel here are not canvas hotkeys or zoom (data-hotkey-boundary).
    <div
      data-testid="inspo-direction"
      data-hotkey-boundary=""
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      style={{ "--dir-left": `${leftInset + 16}px`, "--dir-phone-left": `${phoneLeft}px` } as CSSProperties}
      className="pointer-events-none fixed top-[72px] left-(--dir-left) z-40 flex w-[380px] flex-col items-start gap-2 max-sm:right-2 max-sm:left-(--dir-phone-left) max-sm:top-16 max-sm:w-auto"
    >
      {!open && fits ? (
        <button type="button" data-testid="inspo-get-direction" className={`${chip} ${material}`} disabled={busy} onClick={() => void get()}>
          {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
          Get direction · {itemIds.length}
        </button>
      ) : null}
      {!open && error?.ids === selection ? <p role="alert" className={`pointer-events-auto rounded-xl px-3 py-2 text-xs text-destructive ${material}`}>{error.message}</p> : null}
      <AnimatePresence>
        {open ? (
          <motion.aside
            key={open.source}
            role="dialog"
            aria-modal="false"
            aria-label="Design direction"
            data-testid="inspo-direction-card"
            // Absolute over the chip's spot: when it leaves and the chip returns, nothing pushes it down mid-exit. Ends 12px
            // above the canvas dock capsule (72 top + 84 bottom + 52 capsule + 12). The body scrolls, not the card, so
            // the close button stays put (review design/2y WARN 9).
            className={`pointer-events-auto absolute top-0 left-0 flex max-h-[calc(100dvh-220px)] w-full flex-col overflow-hidden rounded-[20px] ${material} max-sm:max-h-[calc(54dvh-80px)]`}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setOpen(null);
              }
            }}
            {...cardMotion(reduced)}
          >
            <button
              type="button"
              data-testid="inspo-direction-close"
              aria-label="Close direction"
              className="absolute top-3 right-3 z-10 grid size-7 place-items-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-800 hover:text-white max-sm:size-11"
              onClick={() => setOpen(null)}
            >
              <X className="size-4" aria-hidden />
            </button>
            <div ref={body.ref} data-direction-scroll style={fadeMaskY(body.fade)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
              <div className="[&_header]:pr-8 max-sm:[&_header]:pr-12">
                <DirectionBlock source={open.source} />
              </div>
              {capabilities.agent ? <div className="mt-4">
                <ComponentSearch initialQuery={componentQueryFor(open.direction.structure)} />
              </div> : null}
            </div>
          </motion.aside>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
