"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, control } from "@/ui";
import { hasOpenTrap } from "./focus-trap";
import { useSelection } from "./stores";

type ToastInput = { action?: { label: string; run: () => void }; message: string; tone?: "info" | "error"; link?: { href: string; label: string }; durationMs?: number };
type ToastState = ToastInput & { id: number };

let current: ToastState | null = null, seq = 0;
const subs = new Set<() => void>();
export const TOAST_BOTTOM_PX = 92;
const emit = () => subs.forEach((s) => s());
const subscribe = (fn: () => void) => { subs.add(fn); return () => void subs.delete(fn); };

export const showToast = (t: ToastInput) => { current = { ...t, id: ++seq }; emit(); };
export const hideToast = (id?: number) => { if (id === undefined || current?.id === id) { current = null; emit(); } };

export function Toaster() {
  const toast = useSyncExternalStore(subscribe, () => current, () => null);
  if (!toast || typeof document === "undefined") return null;
  return <Toast toast={toast} />;
}

function Toast({ toast }: { toast: ToastState }) {
  const aboveSelection = useSelection().active;
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false);
  const remaining = useRef({ id: -1, ms: 0 });
  const paused = hover || focus;
  useEffect(() => {
    if (remaining.current.id !== toast.id) {
      remaining.current = { id: toast.id, ms: Math.max(toast.action || toast.link ? 10000 : 0, toast.durationMs ?? 5000) };
    }
    if (paused) return;
    const start = Date.now();
    const timer = setTimeout(() => hideToast(toast.id), remaining.current.ms);
    return () => {
      clearTimeout(timer);
      remaining.current.ms -= Date.now() - start;
    };
  }, [paused, toast]);
  return createPortal(
    <div data-testid="toast-layer" style={aboveSelection ? { top: "max(1rem, env(safe-area-inset-top))" } : { bottom: TOAST_BOTTOM_PX }} className="pointer-events-none fixed inset-x-0 z-[110] flex justify-center px-page">
      <div role={toast.tone === "error" ? "alert" : "status"} data-testid="toast"
        // A press here must neither close the dialog below nor take the focus its keys need.
        onPointerDown={e => e.stopPropagation()} onMouseDown={e => { if (hasOpenTrap()) e.preventDefault(); }}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        onFocus={() => setFocus(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}
        data-tone={toast.tone ?? "info"} className={cn("pointer-events-auto flex min-h-row max-w-full flex-wrap items-center gap-x-stack gap-y-2 rounded-card border border-white/10 bg-raised p-2 pl-4 text-sm text-white shadow-lg sm:max-w-xl sm:flex-nowrap", toast.tone === "error" && "text-destructive", !toast.link && !toast.action && "pr-4")}>
        <span className="min-w-0 wrap-anywhere">{toast.message}</span>
        {toast.action && <Button className="ml-auto" onClick={() => { hideToast(toast.id); toast.action?.run(); }}>{toast.action.label}</Button>}
        {toast.link && <Link href={toast.link.href} data-testid="toast-link" onClick={() => hideToast(toast.id)} className={cn(control("primary", "md"), "ml-auto")}>{toast.link.label}</Link>}
      </div>
    </div>,
    document.body,
  );
}
