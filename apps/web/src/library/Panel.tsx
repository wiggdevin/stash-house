"use client";
import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "./focus-trap";

export const pill = "inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full bg-gray-900 px-4 text-sm text-white hover:bg-gray-800 disabled:opacity-50";
export const primary = "inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full bg-white px-4 text-sm font-medium text-black enabled:hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-gray-400";
export const field = "h-11 min-w-0 w-full rounded-xl border border-input bg-gray-900 px-3 text-sm text-white";

export function Panel({ title, close, children, side, busy }: { title: string; close: () => void; children: ReactNode; side?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return createPortal(
    <div data-hotkey-boundary className={cn("fixed inset-0 z-[90] flex bg-black/60", side ? "justify-end min-[1152px]:bg-black/15" : "items-center justify-center p-4")}
      onPointerDown={e => { if (!busy && e.target === e.currentTarget) close(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!busy) close(); } }}
        className={cn("w-full break-words space-y-4 overflow-y-auto overscroll-contain border border-border bg-gray-950 p-5 text-sm text-white shadow-xl outline-none motion-safe:animate-chip-in", side ? "max-w-xl" : "max-h-[90dvh] max-w-md rounded-[24px]")}>
        <header className="flex items-center justify-between gap-3"><h2 className="text-xl">{title}</h2><button type="button" aria-label="Close" disabled={busy} className={cn(pill,"px-0")} onClick={close}><X className="size-5" /></button></header>
        {children}
      </div>
    </div>, document.body);
}
