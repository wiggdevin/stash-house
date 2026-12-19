"use client";
import { Check } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onPinHostChange, pinGeneratedPanel, pinHostReady, viewPinnedPanel, watchPinnedPanel, type PinPanelInput } from "./pin";

const BTN = "min-h-9 max-sm:min-h-11 rounded-full px-3 text-xs font-medium text-gray-200 ring-1 ring-gray-700 hover:bg-gray-800 disabled:opacity-50";

export function PinToCanvasButton({ panel }: { panel: PinPanelInput }) {
  const ready = useSyncExternalStore(onPinHostChange, pinHostReady, () => false);
  const ref = useRef<HTMLButtonElement>(null), viewRef = useRef<HTMLButtonElement>(null), moveFocus = useRef(false);
  const [error, setError] = useState(""), [pinnedId, setPinnedId] = useState<string | null>(null);
  useEffect(() => (pinnedId ? watchPinnedPanel(pinnedId, () => setPinnedId(null)) : undefined), [pinnedId]);
  useEffect(() => { if (pinnedId && moveFocus.current) viewRef.current?.focus(); moveFocus.current = false; }, [pinnedId]);
  const pin = () => {
    const r = pinGeneratedPanel(panel, ref.current?.closest("[data-testid=agent-generated-block]") ?? null);
    moveFocus.current = r.ok && ref.current === document.activeElement;
    setPinnedId(r.ok ? r.id : null);
    setError(r.ok ? "" : r.message);
  };
  return (
    <div className="mt-2 flex items-center gap-2">
      {pinnedId ? (
        <>
          <span role="status" data-testid="genui-pinned" className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Check className="size-3.5 text-emerald-400" aria-hidden />Pinned</span>
          <button ref={viewRef} type="button" data-testid="genui-view-on-canvas" className={BTN} onClick={() => viewPinnedPanel(pinnedId)}>View on canvas</button>
        </>
      ) : (
        <>
          <button ref={ref} type="button" data-testid="genui-pin-to-canvas" className={BTN} disabled={!ready} onClick={pin} title={ready ? undefined : "Open a canvas to pin this panel"}>Pin to canvas</button>
          {error && <span role="status" className="text-xs text-muted-foreground">{error}</span>}
        </>
      )}
    </div>
  );
}
