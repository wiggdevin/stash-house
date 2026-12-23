"use client";
import { Check, Pin } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onPinHostChange, pinGeneratedPanel, pinHostReady, viewPinnedPanel, watchPinnedPanel, type PinPanelInput } from "./pin";
import { Button, Tooltip } from "@/ui";

export function PinToCanvasButton({ panel }: { panel: PinPanelInput }) {
  const ready = useSyncExternalStore(onPinHostChange, pinHostReady, () => false);
  const ref = useRef<HTMLButtonElement>(null), viewRef = useRef<HTMLButtonElement>(null), moveFocus = useRef(false);
  const [error, setError] = useState(""), [pinnedId, setPinnedId] = useState<string | null>(null);
  useEffect(() => (pinnedId ? watchPinnedPanel(pinnedId, () => setPinnedId(null)) : undefined), [pinnedId]);
  useEffect(() => { if (pinnedId && moveFocus.current) viewRef.current?.focus(); moveFocus.current = false; }, [pinnedId]);
  useEffect(() => setError(""), [ready]);
  const pin = () => {
    const r = pinGeneratedPanel(panel, ref.current?.closest("[data-testid=agent-generated-block]") ?? null);
    moveFocus.current = r.ok && ref.current === document.activeElement;
    setPinnedId(r.ok ? r.id : null);
    setError(r.ok ? "" : r.message);
  };
  // Without a canvas the button stays reachable, so hover, focus and a tap can each say why.
  const pinButton = <Button ref={ref} size="sm" variant="quiet" icon={Pin} data-testid="genui-pin-to-canvas" aria-disabled={!ready || undefined} onClick={pin}>Pin to canvas</Button>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {pinnedId ? (
        <>
          <span role="status" data-testid="genui-pinned" className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Check className="size-4" aria-hidden />Pinned</span>
          <Button ref={viewRef} size="sm" variant="secondary" data-testid="genui-view-on-canvas" onClick={() => viewPinnedPanel(pinnedId)}>View on canvas</Button>
        </>
      ) : (
        <>
          <Tooltip label="Open a canvas to pin this panel" muted={ready}>{pinButton}</Tooltip>
          {error && <span role="status" className="text-xs text-muted-foreground">{error}</span>}
        </>
      )}
    </div>
  );
}
