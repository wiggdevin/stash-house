"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Popover({ open, onClose, children, label, className, testId }: {
  open: boolean; onClose: () => void; children: ReactNode; label: string; className?: string; testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as Element | null)?.closest?.("[data-escape-local]")) { e.stopPropagation(); onClose(); }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey, true); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={ref} role="dialog" aria-label={label} data-testid={testId} className={cn("absolute top-full right-0 z-40 mt-2 rounded-2xl border-[1.5px] border-white/10 bg-gray-950/85 p-2 text-sm text-white shadow-lg backdrop-blur-[50px]", className)}>
      {children}
    </div>
  );
}
