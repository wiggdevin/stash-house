"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { Button } from "@/ui";
import { useFocusTrap } from "../focus-trap";

export function ConfirmDialog({ title, children, confirm, busy, danger, disabled, error, onConfirm, onCancel: cancel, testId }: {
  title: string; children: ReactNode; confirm: string; busy?: boolean; danger?: boolean; disabled?: boolean; error?: string | null; onConfirm: () => void; onCancel: () => void; testId: string;
}) {
  const onCancel = useCallback(() => { if (!busy) cancel(); }, [busy, cancel]);
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useFocusTrap(ref, true);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } };
    document.addEventListener("keydown", onKey, true);
    return () => { cancelAnimationFrame(id); document.removeEventListener("keydown", onKey, true); };
  }, [onCancel]);
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center p-4" data-hotkey-boundary>
      <div aria-hidden onClick={onCancel} className={cn("absolute inset-0 bg-black/60 transition-opacity duration-slide", shown ? "opacity-100" : "opacity-0")} />
      <div ref={ref} role="dialog" aria-modal="true" tabIndex={-1} aria-labelledby={`${testId}-title`} aria-describedby={`${testId}-text`} aria-busy={busy} data-testid={testId} className={cn("relative max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-panel border border-white/10 bg-surface p-block text-gray-300 shadow-2xl outline-none transition-[transform,opacity] duration-slide ease-[cubic-bezier(.3,0,0,1)]", shown ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0")}>
        <h2 id={`${testId}-title`} className="text-xl font-medium wrap-anywhere text-white">{title}</h2>
        <div id={`${testId}-text`} className="mt-3 text-sm2 wrap-anywhere">{children}</div>
        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        <div className="mt-block flex flex-wrap justify-end gap-2">
          <Button data-autofocus variant="quiet" data-testid={`${testId}-cancel`} disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button variant={danger ? "danger" : "primary"} data-testid={`${testId}-confirm`} disabled={disabled} busy={busy} onClick={onConfirm}>{confirm}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
