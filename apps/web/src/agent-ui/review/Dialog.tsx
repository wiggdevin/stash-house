import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ReviewPreview } from "@/contracts/frame-review";
import { useFocusTrap } from "@/library/focus-trap";
import { useHotkeyScope } from "@/library/hotkeys";
import { cn } from "@/lib/cn";

export const target = "min-h-9 rounded-full px-3 text-[13px] font-medium outline-none hover:bg-white/[.06] focus-visible:ring-2 focus-visible:ring-gray-300 disabled:opacity-40 max-sm:min-h-11 pointer-coarse:min-h-11";
export const primary = cn(target, "bg-white text-black hover:bg-gray-200");
export const clients = { "claude-code": "Claude Code", codex: "Codex" };

export function ReviewDialog({ title, busy, close, children, comparing }: {
  title: string; busy: boolean; close: () => void; children: ReactNode; comparing?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useId();
  useFocusTrap(root);
  useHotkeyScope("frame-review", { blocking: true });
  useEffect(() => {
    // A disabled or removed action can drop focus onto the canvas shortcut target.
    if (document.activeElement === document.body) root.current?.focus({ preventScroll: true });
  });

  // The canvas owns pointer gestures even through a React portal.
  return createPortal(
    <div data-hotkey-boundary className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3"
      onPointerDown={e => e.stopPropagation()} onClick={e => { if (!busy && e.target === e.currentTarget) close(); }}
      onKeyDown={e => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        if (!busy) close();
      }}>
      <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={heading} aria-busy={busy}
        className={cn("max-h-[94dvh] w-full min-w-0 animate-chip-in overflow-y-auto overscroll-contain rounded-[20px] border border-white/[.06] bg-gray-950 text-sm text-gray-300 shadow-2xl outline-none wrap-anywhere", comparing ? "max-w-5xl" : "max-w-3xl")}>
        <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-white/[.06] bg-gray-950 py-2 pr-2 pl-4">
          <h2 id={heading} className="text-base font-medium text-white">{title}</h2>
          <button type="button" className={target} data-autofocus disabled={busy} onClick={close}>{comparing ? "Close" : "Cancel"}</button>
        </header>
        <div className="space-y-4 p-4">{children}</div>
      </div>
    </div>, document.body,
  );
}

export function FrozenImage({ preview, onLoad, onError }: {
  preview: ReviewPreview; onLoad?: () => void; onError?: () => void;
}) {
  const { image } = preview;
  return (
    <img alt="Frozen frame" src={`data:${image.mimeType};base64,${image.data}`} width={image.width} height={image.height}
      draggable={false} onLoad={onLoad} onError={onError}
      className="max-h-[32dvh] w-full rounded-grid bg-page object-contain" />
  );
}
