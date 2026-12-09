"use client";
/**
 * Merge / duplicate confirm dialog (Maker-B), after Savee's confirm dialogs in DESIGN.md: 428px wide, p40, r20,
 * #1e1e1e, heading 22/27.5 500, two 168x46 buttons 12px apart (primary #fdfdfd), a 350ms slide in. Below 480px it is
 * 358px wide with p24 and stacked 310x46 buttons. Escape or the backdrop cancels; focus stays inside while open.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "../focus-trap";

export interface ConfirmDialogProps {
  title: string;
  children: ReactNode;
  confirm: string;
  busy?: boolean;
  disabled?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  testId: string;
}

export function ConfirmDialog({ title, children, confirm, busy, disabled, error, onConfirm, onCancel: cancel, testId }: ConfirmDialogProps) {
  // While the request runs the dialog stays: closing it would hide a write that is still going (audit 2026-12-09 #107).
  const onCancel = useCallback(() => {
    if (!busy) cancel();
  }, [busy, cancel]);
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useFocusTrap(ref, true);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") (e.stopPropagation(), onCancel());
    };
    document.addEventListener("keydown", onKey, true);
    return () => (cancelAnimationFrame(id), document.removeEventListener("keydown", onKey, true));
  }, [onCancel]);
  const btn = "h-[46px] w-full rounded-full text-[15px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400 min-[480px]:w-[168px]";
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center p-4" data-hotkey-boundary>
      <div aria-hidden onClick={onCancel} className={cn("absolute inset-0 bg-black/60 transition-opacity duration-slide", shown ? "opacity-100" : "opacity-0")} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${testId}-title`}
        data-testid={testId}
        className={cn(
          "relative w-[358px] max-w-full rounded-[20px] bg-[#1e1e1e] p-6 text-[#d4d4d4] shadow-2xl transition-[transform,opacity] duration-slide ease-[cubic-bezier(.3,0,0,1)] min-[480px]:w-[428px] min-[480px]:p-10",
          shown ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0",
        )}
      >
        <h2 id={`${testId}-title`} className="text-[22px] leading-[27.5px] font-medium text-white">
          {title}
        </h2>
        <div className="mt-3 text-[15px] leading-[22px]">{children}</div>
        {error ? (
          <p role="alert" className="mt-3 text-[14px] text-red-300">
            {error}
          </p>
        ) : null}
        <div className="mt-8 flex flex-col-reverse gap-3 min-[480px]:flex-row min-[480px]:justify-end">
          <button type="button" data-testid={`${testId}-cancel`} disabled={busy} onClick={onCancel} className={cn(btn, "bg-white/[.08] text-white hover:bg-white/[.12] disabled:opacity-40")}>
            Cancel
          </button>
          <button
            type="button"
            data-testid={`${testId}-confirm`}
            disabled={disabled || busy}
            onClick={onConfirm}
            className={cn(btn, "bg-[#fdfdfd] text-[#0e0e0e] hover:bg-white disabled:opacity-40")}
          >
            {busy ? "Working…" : confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
