"use client";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";

type ToastInput = { action?: { label: string; run: () => void }; message: string; tone?: "info" | "error"; link?: { href: string; label: string }; durationMs?: number };
type ToastState = ToastInput & { id: number };

let current: ToastState | null = null, seq = 0;
const subs = new Set<() => void>();
export const TOAST_TOP_PX = 94;
const emit = () => subs.forEach((s) => s());
const subscribe = (fn: () => void) => { subs.add(fn); return () => void subs.delete(fn); };

export const showToast = (t: ToastInput) => { current = { ...t, id: ++seq }; emit(); };
export const hideToast = (id?: number) => { if (id === undefined || current?.id === id) { current = null; emit(); } };

export function Toaster() {
  const toast = useSyncExternalStore(subscribe, () => current, () => null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => hideToast(toast.id), toast.durationMs ?? 5000);
    return () => clearTimeout(t);
  }, [toast]);
  if (!toast || typeof document === "undefined") return null;
  return createPortal(
    <div data-testid="toast-layer" style={{ top: TOAST_TOP_PX }} className="pointer-events-none fixed inset-x-0 z-[70] flex justify-center px-page">
      <div role={toast.tone === "error" ? "alert" : "status"} data-testid="toast" data-tone={toast.tone ?? "info"} className={cn("pointer-events-auto flex max-w-full items-center gap-3 rounded-full bg-gray-900 py-2 pr-2 pl-4 text-sm text-white shadow-lg", toast.tone === "error" && "bg-red-950 text-red-100", !toast.link && "pr-4")}>
        <span className="min-w-0 truncate">{toast.message}</span>
        {toast.action && <button className="min-h-11 shrink-0 rounded-full bg-white px-4 text-black" onClick={() => { hideToast(toast.id); toast.action?.run(); }}>{toast.action.label}</button>}
        {toast.link && <Link href={toast.link.href} data-testid="toast-link" onClick={() => hideToast(toast.id)} className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200">{toast.link.label}</Link>}
      </div>
    </div>,
    document.body,
  );
}
