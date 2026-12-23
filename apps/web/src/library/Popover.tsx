"use client";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/cn";

export function Popover({ open, onClose, children, label, className, testId, trigger, keepMounted }: {
  open: boolean; onClose: () => void; children: ReactNode; label: string; className?: string; testId?: string; keepMounted?: boolean; trigger?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const panel = ref.current, target = e.target as Node;
      if (panel && !panel.contains(target) && !(trigger?.current ?? panel.parentElement)?.contains(target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as Element | null)?.closest?.("[data-escape-local]")) { e.stopPropagation(); onClose(); }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey, true); };
  }, [open, onClose, trigger]);
  if (!open && !keepMounted) return null;
  return (
    <div ref={ref} hidden={!open} role="dialog" aria-label={label} data-testid={testId} className={cn("absolute top-full right-0 z-40 mt-2 rounded-2xl border-[1.5px] border-white/10 bg-gray-950/85 p-2 text-sm text-white shadow-lg backdrop-blur-[50px]", className)}>
      {children}
    </div>
  );
}
