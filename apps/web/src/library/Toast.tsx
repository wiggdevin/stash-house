"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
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
    <div data-testid="toast-layer" style={aboveSelection ? { top: "max(1rem, env(safe-area-inset-top))" } : { bottom: TOAST_BOTTOM_PX }} className="pointer-events-none fixed inset-x-0 z-[70] flex justify-center px-page">
      <div role={toast.tone === "error" ? "alert" : "status"} data-testid="toast"
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        onFocus={() => setFocus(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}
        data-tone={toast.tone ?? "info"} className={cn("pointer-events-auto flex max-w-full items-center gap-3 rounded-full bg-gray-900 py-2 pr-2 pl-4 text-sm text-white shadow-lg", toast.tone === "error" && "bg-red-950 text-red-100", !toast.link && "pr-4", aboveSelection && "rounded-card max-sm:flex-wrap")}>
        <span className={aboveSelection ? "min-w-0 [overflow-wrap:anywhere]" : "min-w-0 truncate"}>{toast.message}</span>
        {toast.action && <button className="min-h-11 shrink-0 rounded-full bg-white px-4 text-black" onClick={() => { hideToast(toast.id); toast.action?.run(); }}>{toast.action.label}</button>}
        {toast.link && <Link href={toast.link.href} data-testid="toast-link" onClick={() => hideToast(toast.id)} className="inline-flex h-11 shrink-0 items-center rounded-full bg-white px-3 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200">{toast.link.label}</Link>}
      </div>
    </div>,
    document.body,
  );
}
