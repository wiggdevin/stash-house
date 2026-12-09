"use client";
/**
 * "Pin to canvas" under a generated panel in the chat (wired in by the integrator; slice 2A). Once pinned the button
 * gives way to a check and "View on canvas", which selects and shows that panel (and closes the phone chat sheet in
 * front of it); there is no second pin (3z NIT 17). The pin button returns once that panel is gone.
 */
import { Check } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onPinHostChange, pinGeneratedPanel, pinHostReady, viewPinnedPanel, watchPinnedPanel, type PinPanelInput } from "./pin";

const button = "min-h-9 max-sm:min-h-11 rounded-full px-3 text-xs font-medium text-gray-200 ring-1 ring-gray-700 hover:bg-gray-800 disabled:opacity-50";

export function PinToCanvasButton({ panel }: { panel: PinPanelInput }) {
  const ready = useSyncExternalStore(onPinHostChange, pinHostReady, () => false);
  const ref = useRef<HTMLButtonElement>(null);
  const viewRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState("");
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  useEffect(() => {
    if (!pinnedId) return;
    return watchPinnedPanel(pinnedId, () => setPinnedId(null));
  }, [pinnedId]);
  // The pin button goes away under the pointer: focus moves to View on canvas, so it never drops to the page (the dock
  // would stop hearing Escape; review NIT 20).
  const moveFocus = useRef(false);
  useEffect(() => {
    if (pinnedId && moveFocus.current) viewRef.current?.focus();
    moveFocus.current = false;
  }, [pinnedId]);
  const pin = () => {
    const r = pinGeneratedPanel(panel, ref.current?.closest("[data-testid=agent-generated-block]") ?? null);
    moveFocus.current = r.ok && ref.current === document.activeElement;
    setPinnedId(r.ok ? r.id : null);
    setError(r.ok ? "" : r.message);
  };
  if (pinnedId)
    return (
      <div className="mt-2 flex items-center gap-2">
        <span role="status" data-testid="genui-pinned" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Check className="size-3.5 text-emerald-400" aria-hidden />
          Pinned
        </span>
        <button ref={viewRef} type="button" data-testid="genui-view-on-canvas" className={button} onClick={() => viewPinnedPanel(pinnedId)}>
          View on canvas
        </button>
      </div>
    );
  return (
    <div className="mt-2 flex items-center gap-2">
      <button ref={ref} type="button" data-testid="genui-pin-to-canvas" className={button} disabled={!ready} onClick={pin} title={ready ? undefined : "Open a canvas to pin this panel"}>
        Pin to canvas
      </button>
      {error ? (
        <span role="status" className="text-xs text-muted-foreground">
          {error}
        </span>
      ) : null}
    </div>
  );
}
