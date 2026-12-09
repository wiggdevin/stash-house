"use client";
/**
 * One toast at a time, top centre under the nav pill (owner: integrator, for the library). A module-level store so a toast
 * outlives the tile or modal that raised it (virtualised tiles unmount on scroll; the modal closes on navigate).
 * Mounted once in providers.tsx. A toast may carry one link ("Open canvas").
 * It sits at the top because the agent dock owns the bottom centre (review design/2y BLOCK 1).
 */
import Link from "@/lib/auth/scoped-link";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";

export interface ToastInput {
  message: string;
  tone?: "info" | "error";
  link?: { href: string; label: string };
  /** ms before it hides; default 5000. */
  durationMs?: number;
}
interface ToastState extends ToastInput {
  id: number;
}

let current: ToastState | null = null;
let seq = 0;
const subs = new Set<() => void>();
/** Toast top edge: 12px under the nav pill (18px from the top, 64px high, `library/Nav.tsx`). */
export const TOAST_TOP_PX = 18 + 64 + 12;
const emit = () => subs.forEach((s) => s());

export function showToast(t: ToastInput): void {
  current = { ...t, id: ++seq };
  emit();
}
export function hideToast(id?: number): void {
  if (id !== undefined && current?.id !== id) return;
  current = null;
  emit();
}
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => void subs.delete(fn);
};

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
      <div
        role={toast.tone === "error" ? "alert" : "status"}
        data-testid="toast"
        data-tone={toast.tone ?? "info"}
        className={cn(
          "pointer-events-auto flex max-w-full items-center gap-3 rounded-full bg-gray-900 py-2 pr-2 pl-4 text-sm text-white shadow-lg",
          toast.tone === "error" && "bg-red-950 text-red-100",
          !toast.link && "pr-4",
        )}
      >
        <span className="min-w-0 truncate">{toast.message}</span>
        {toast.link ? (
          <Link
            href={toast.link.href}
            data-testid="toast-link"
            onClick={() => hideToast(toast.id)}
            className="inline-flex h-8 shrink-0 items-center rounded-full bg-white px-3 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200"
          >
            {toast.link.label}
          </Link>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
