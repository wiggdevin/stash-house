"use client";
import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { control, focusRing, IconButton } from "@/ui";
import { useFocusTrap } from "./focus-trap";

export const pill = cn(control("secondary", "lg"), "min-w-11 px-4 text-sm");
export const primary = cn(control("primary", "lg"), "min-w-11 px-4 text-sm");
export const field = cn("h-11 min-w-0 w-full rounded-row border border-white/10 bg-field px-3 text-base text-white sm:text-sm", focusRing);

export function Panel({ title, close, children, side, busy }: { title: string; close: () => void; children: ReactNode; side?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return createPortal(
    <div data-hotkey-boundary className={cn("fixed inset-0 z-[90] flex bg-black/60", side ? "justify-end min-[1152px]:bg-black/15" : "items-center justify-center p-4")}
      onPointerDown={e => { if (!busy && e.target === e.currentTarget) close(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        // React also bubbles keys from dialogs portalled out of this one. Those close themselves.
        onKeyDown={e => { if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) { e.preventDefault(); e.stopPropagation(); if (!busy) close(); } }}
        className={cn("w-full break-words space-y-4 overflow-y-auto overscroll-contain border border-white/10 bg-surface p-panel text-sm text-white shadow-xl outline-none motion-safe:animate-chip-in", side ? "max-w-xl" : "max-h-[90dvh] max-w-md rounded-panel")}>
        <header className="flex items-center justify-between gap-stack">
          <h2 className="min-w-0 text-xl">{title}</h2>
          <IconButton label="Close" icon={X} size="lg" shortcut="Escape" disabled={busy} onClick={close} />
        </header>
        {children}
      </div>
    </div>, document.body);
}
